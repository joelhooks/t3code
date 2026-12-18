import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import type { ScrawlCapture, ScrawlChange, ScrawlViewport } from "./ScrawlCanvas";
import type { ScrawlFrame } from "./scrawlPayload";

const MAX_VIEWS = 16;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_HISTORY = MAX_VIEWS * 2;

type Frame = ScrawlCapture & { readonly atMs: number };
type Mark = { readonly atMs: number; readonly tool: "pen" | "arrow" };

function sameView(a: ScrawlViewport, b: ScrawlViewport) {
  return (
    a.width === b.width &&
    a.height === b.height &&
    Math.abs(a.zoom - b.zoom) < 0.02 &&
    Math.abs(a.x - b.x) < a.width * 0.18 &&
    Math.abs(a.y - b.y) < a.height * 0.18
  );
}

// Keep a short history of earlier versions until review, so undo on a different
// part of the page can still restore the previous picture without scrolling back.
function selectedViews(history: readonly Frame[]) {
  const views: Frame[] = [];
  for (const frame of history) {
    const previous = views.at(-1);
    if (
      previous &&
      sameView(previous, frame) &&
      previous.markIds.every((id) => frame.markIds.includes(id))
    ) {
      if (previous.markIds.length === frame.markIds.length) continue;
      views.pop();
    }
    views.push(frame);
  }
  return views;
}

function leastUseful(frames: readonly Frame[]) {
  let victim = 0;
  let min = Infinity;
  let lowestRank = Infinity;
  const shown = new Set<number>();
  for (let i = 0; i < frames.length - 1; i++) {
    const frame = frames[i]!;
    const gap = frames[i + 1]!.atMs - (frames[i - 1]?.atMs ?? 0);
    const firstMarkView = frame.markIds.some((id) => !shown.has(id));
    for (const id of frame.markIds) shown.add(id);
    const rank = firstMarkView ? 2 : i === 0 ? 1 : 0;
    if (rank < lowestRank || (rank === lowestRank && gap < min)) {
      lowestRank = rank;
      min = gap;
      victim = i;
    }
  }
  return victim;
}

export class ScrawlTimeline {
  private history: Frame[] = [];
  private readonly marks = new Map<number, Mark>();
  private live: readonly number[] = [];
  private pending: Promise<void> | null = null;
  private next: number | null = null;
  private version = 0;
  private closed = false;
  private trimmed = false;
  private missed = false;
  private narrationStartMs = 0;

  constructor(
    private readonly snapshot: () => Promise<ScrawlCapture>,
    private readonly release: (uri: string) => void,
  ) {}

  get hasMarks() {
    return this.marks.size > 0;
  }

  narrationTime(ms: number) {
    return this.narrationStartMs + ms;
  }

  beginNarration(atMs: number) {
    this.narrationStartMs = atMs;
    // A new recording needs only the marked views from earlier attempts.
    this.keep(this.history.filter((frame) => frame.markIds.length > 0));
    return this.capture(atMs);
  }

  change(change: ScrawlChange, atMs: number, captureUnmarked = true) {
    if (this.closed) return;
    this.version++;
    if (change.reason === "draw") {
      const id = change.markIds.at(-1);
      if (id !== undefined) this.marks.set(id, { atMs, tool: change.tool });
    } else if (change.reason === "clear") {
      this.marks.clear();
      this.keep(this.history.filter((frame) => frame.markIds.length === 0));
    } else if (change.reason === "undo") {
      const removed = this.live.filter((id) => !change.markIds.includes(id));
      for (const id of removed) this.marks.delete(id);
      this.keep(this.history.filter((frame) => !frame.markIds.some((id) => removed.includes(id))));
    }
    this.live = change.markIds;
    if (!captureUnmarked && !this.live.length) return;
    return this.capture(atMs);
  }

  capture(atMs: number, page?: ScrawlViewport) {
    if (this.closed) return;
    const last = this.history.at(-1);
    if (page && last && sameView(last, page)) return;
    this.next = atMs;
    if (!this.pending) this.pending = this.drain();
    return this.pending;
  }

  private async drain() {
    while (this.next !== null) {
      const atMs = this.next;
      this.next = null;
      const version = this.version;
      try {
        const image = await this.snapshot();
        const oversized = image.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
        const abandoned = atMs < this.narrationStartMs && image.markIds.length === 0;
        if (this.closed || version !== this.version || oversized || abandoned) {
          this.release(image.uri);
          if (oversized) this.missed = true;
          continue;
        }
        const last = this.history.at(-1);
        if (
          last &&
          sameView(last, image) &&
          image.markIds.length === last.markIds.length &&
          image.markIds.every((id) => last.markIds.includes(id))
        ) {
          if (last.atMs >= this.narrationStartMs) {
            this.release(image.uri);
            continue;
          }
          // Keep the mark's original time and link this view to the start of narration.
          this.drop(this.history.length - 1);
        }
        this.history.push({ ...image, atMs });
        while (
          this.history.length > MAX_HISTORY ||
          this.history.reduce((sum, frame) => sum + frame.sizeBytes, 0) > MAX_BYTES
        ) {
          const chosen = selectedViews(this.history);
          const discarded = this.history.find((frame) => !chosen.includes(frame));
          if (discarded) this.keep(this.history.filter((frame) => frame !== discarded));
          else {
            this.trimmed = true;
            this.drop(leastUseful(this.history));
          }
        }
      } catch {
        if (this.version === version && this.next === null) this.missed = true;
      }
    }
    this.pending = null;
  }

  private keep(frames: Frame[]) {
    for (const image of this.history) {
      if (!frames.includes(image)) this.release(image.uri);
    }
    this.history = frames;
  }

  private drop(index: number) {
    const removed = this.history.splice(index, 1)[0];
    if (removed) this.release(removed.uri);
  }

  async finish({ markedOnly = false } = {}) {
    await this.pending;
    this.closed = true;
    if (markedOnly) this.keep(this.history.filter((frame) => frame.markIds.length > 0));
    this.keep(selectedViews(this.history));
    while (this.history.length > MAX_VIEWS) {
      this.trimmed = true;
      this.drop(leastUseful(this.history));
      this.keep(selectedViews(this.history));
    }
    const frames: ScrawlFrame[] = this.history.map((frame) => ({
      atMs: frame.atMs,
      uri: frame.uri,
      sizeBytes: frame.sizeBytes,
      mimeType: frame.mimeType,
      scrollY: frame.y / frame.zoom,
      viewportHeight: frame.height / frame.zoom,
      marks: frame.markIds.flatMap((id) => this.marks.get(id) ?? []),
      markCount: frame.markIds.length,
    }));
    return { frames, partial: this.missed || this.trimmed };
  }

  dispose() {
    this.closed = true;
    this.next = null;
    this.keep([]);
    this.marks.clear();
  }
}
