import { useSyncExternalStore } from "react";

import { uuidv4 } from "../../../lib/uuid";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import type {
  DictationMarkupScreen,
  DictationMarkupStroke,
  DictationMarkupTile,
} from "./dictationMarkup";

export interface DictationMarkupMosaicCapture {
  readonly uri: string;
  readonly sizeBytes: number;
}

export interface DictationMarkupMosaicJob {
  readonly id: string;
  readonly tiles: ReadonlyArray<DictationMarkupTile>;
  readonly resolve: (capture: DictationMarkupMosaicCapture) => void;
  readonly reject: (error: unknown) => void;
}

export interface DictationMarkupAnchor {
  readonly right: number;
  readonly bottom: number;
  readonly height: number;
}

export interface DictationMarkupState {
  readonly ownerKey: string | null;
  readonly overlayOpen: boolean;
  readonly anchor: DictationMarkupAnchor | null;
  readonly canCapture: boolean;
  readonly screens: ReadonlyArray<DictationMarkupScreen>;
  readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  readonly mosaicJob: DictationMarkupMosaicJob | null;
}

const INITIAL_STATE: DictationMarkupState = {
  ownerKey: null,
  overlayOpen: false,
  anchor: null,
  canCapture: false,
  screens: [],
  strokes: [],
  mosaicJob: null,
};

class DictationMarkupStore {
  private state: DictationMarkupState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly ownedScreenUris = new Set<string>();
  private nextStrokeId = 0;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): DictationMarkupState => this.state;

  setCanCapture(canCapture: boolean): void {
    if (this.state.canCapture === canCapture) return;
    this.publish({ ...this.state, canCapture });
  }

  beginSession(ownerKey: string): void {
    this.releaseAllScreens();
    this.rejectMosaicJob(new Error("Markup session restarted"));
    this.publish({
      ...this.state,
      ownerKey,
      overlayOpen: false,
      anchor: null,
      screens: [],
      strokes: [],
      mosaicJob: null,
    });
  }

  openOverlay(ownerKey: string, anchor: DictationMarkupAnchor | null = null): boolean {
    if (this.state.ownerKey !== ownerKey || !this.state.canCapture) return false;
    if (this.state.overlayOpen && this.state.anchor === anchor) return true;
    this.publish({ ...this.state, overlayOpen: true, anchor });
    return true;
  }

  closeOverlay(): void {
    if (!this.state.overlayOpen) return;
    this.publish({ ...this.state, overlayOpen: false, anchor: null });
  }

  addScreen(screen: DictationMarkupScreen): void {
    this.ownedScreenUris.add(screen.uri);
    this.publish({
      ...this.state,
      screens: [...this.state.screens, screen],
    });
  }

  releaseUnusedScreen(screenId: string): void {
    if (this.state.strokes.some((stroke) => stroke.screenId === screenId)) return;
    const screen = this.state.screens.find((item) => item.id === screenId);
    if (!screen) return;
    if (this.ownedScreenUris.delete(screen.uri)) {
      releaseScrawlCapture(screen.uri);
    }
    this.publish({
      ...this.state,
      screens: this.state.screens.filter((item) => item.id !== screenId),
    });
  }

  addStroke(stroke: Omit<DictationMarkupStroke, "id">): DictationMarkupStroke {
    const next: DictationMarkupStroke = { ...stroke, id: ++this.nextStrokeId };
    this.publish({
      ...this.state,
      strokes: [...this.state.strokes, next],
    });
    return next;
  }

  hasMarksForOwner(ownerKey: string | null): boolean {
    return ownerKey !== null && this.state.ownerKey === ownerKey && this.state.strokes.length > 0;
  }

  snapshotForOwner(ownerKey: string): {
    readonly screens: ReadonlyArray<DictationMarkupScreen>;
    readonly strokes: ReadonlyArray<DictationMarkupStroke>;
  } | null {
    if (this.state.ownerKey !== ownerKey || this.state.strokes.length === 0) return null;
    return {
      screens: this.state.screens,
      strokes: this.state.strokes,
    };
  }

  renderMosaic(
    tiles: ReadonlyArray<DictationMarkupTile>,
    signal?: AbortSignal,
  ): Promise<DictationMarkupMosaicCapture> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Markup mosaic capture aborted"));
    }
    this.rejectMosaicJob(new Error("Superseded mosaic capture"));
    const { promise, resolve, reject } = Promise.withResolvers<DictationMarkupMosaicCapture>();
    const job: DictationMarkupMosaicJob = {
      id: uuidv4(),
      tiles,
      resolve,
      reject,
    };
    const onAbort = () => {
      if (this.state.mosaicJob === job) {
        this.publish({ ...this.state, mosaicJob: null });
      }
      reject(new Error("Markup mosaic capture aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.publish({ ...this.state, mosaicJob: job });
    return promise.finally(() => {
      signal?.removeEventListener("abort", onAbort);
      if (this.state.mosaicJob === job) {
        this.publish({ ...this.state, mosaicJob: null });
      }
    });
  }

  clearSession(ownerKey?: string): void {
    if (ownerKey !== undefined && this.state.ownerKey !== ownerKey) return;
    if (
      this.state.ownerKey === null &&
      !this.state.overlayOpen &&
      this.state.screens.length === 0 &&
      this.state.strokes.length === 0 &&
      this.state.mosaicJob === null
    ) {
      return;
    }
    this.rejectMosaicJob(new Error("Markup session ended"));
    this.releaseAllScreens();
    this.publish({
      ...this.state,
      ownerKey: null,
      overlayOpen: false,
      anchor: null,
      screens: [],
      strokes: [],
      mosaicJob: null,
    });
  }

  private rejectMosaicJob(error: Error): void {
    const job = this.state.mosaicJob;
    if (!job) return;
    job.reject(error);
  }

  private releaseAllScreens(): void {
    for (const uri of this.ownedScreenUris) {
      releaseScrawlCapture(uri);
    }
    this.ownedScreenUris.clear();
  }

  private publish(next: DictationMarkupState): void {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}

export const dictationMarkupStore = new DictationMarkupStore();

export function useDictationMarkupState(): DictationMarkupState {
  return useSyncExternalStore(dictationMarkupStore.subscribe, dictationMarkupStore.getSnapshot);
}
