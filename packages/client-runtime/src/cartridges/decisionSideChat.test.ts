import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  OrchestrationMessageContext,
  ThreadId,
  type DecisionInboxItem,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";

import { formatDecisionSideChatTitle } from "./decisionInbox.ts";
import { decisionItemKey } from "./decisionInboxAnswer.ts";
import {
  buildDecisionSideChatMessagePayload,
  buildDecisionSideChatNotePayload,
  buildDecisionSideChatOpeningPayload,
  DECISION_SIDE_CHAT_OPENING_TEXT,
  decisionSideChatKeyForItem,
  findDecisionSideChatForThread,
  hydratePersistedDecisionSideChatsInMap,
  parsePersistedDecisionSideChats,
  reconcileDecisionSideChatItemsInMap,
  reconcileDecisionSideChatLinks,
  removeDecisionSideChatByThreadFromMap,
  removeDecisionSideChatLinkFromMap,
  resolveDecisionSideChatActivity,
  resolveDecisionSideChatLink,
  serializePersistedDecisionSideChats,
  setDecisionSideChatLinkInMap,
  shouldAttachDecisionSideChatContext,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatLink,
  type PersistedDecisionSideChatEntry,
} from "./decisionSideChat.ts";
import { resolveUserMessagePresentation, withoutDecisionReferences } from "../userMessage.ts";

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

function makeItem(overrides: Partial<DecisionInboxItem> = {}): DecisionInboxItem {
  return {
    itemId: "dec-1",
    project: "demo",
    desk: "Billing",
    kind: "decision",
    title: "Approve annual renewal invoice?",
    statusSummary: "Vendor waiting on PO before Friday.",
    why: "Annual term saves 15% over monthly billing.",
    facts: [
      { k: "Amount", v: "$1,200/yr" },
      { k: "Owner", v: "Ops" },
    ],
    body: "Invoice matches last year's seat count.",
    choices: [
      {
        key: "plan",
        label: "Plan",
        suggest: "approve",
        options: [
          { id: "approve", label: "Approve", outcome: "Renews for 12 months." },
          { id: "hold", label: "Hold", outcome: "" },
        ],
      },
    ],
    refs: ["inv-42"],
    createdAt: "2026-06-01T10:00:00.000Z",
    urgency: "now",
    status: "open",
    ...overrides,
  };
}

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");

describe("decisionSideChat", () => {
  it("formats a concise side-chat title from the decision card", () => {
    expect(formatDecisionSideChatTitle(makeItem({ title: "  Ship\n  the release?  " }))).toBe(
      "Ship the release?",
    );
    expect(formatDecisionSideChatTitle(makeItem({ title: "   " }))).toBe("Decision");
    const longTitle = formatDecisionSideChatTitle(makeItem({ title: "A".repeat(120) }));
    expect(longTitle.length).toBeLessThanOrEqual(60);
  });

  it("produces wire-compatible message context that expands for providers and stays hidden in UI", () => {
    const item = makeItem();
    const payload = buildDecisionSideChatMessagePayload({
      text: "Why does this need annual billing instead of monthly?",
      item,
    });

    const decoded = decodeMessageContext(payload.context);
    expect(decoded.records).toHaveLength(1);
    expect(decoded.records[0]?.kind).toBe("decision");

    const projected = projectComposerContextForProvider({
      text: payload.text,
      records: decoded.records,
    });
    expect(projected).toContain("Why does this need annual billing instead of monthly?");
    expect(projected).toContain('<t3_context version="1">');
    expect(projected).toContain('<context kind="decision"');
    expect(projected).toContain("Desk: Billing");
    expect(projected).toContain("Status: Vendor waiting on PO before Friday.");
    expect(projected).toContain("- Amount: $1,200/yr");

    expect(withoutDecisionReferences(payload.text, decoded)).toBe(
      "Why does this need annual billing instead of monthly?",
    );
    expect(
      resolveUserMessagePresentation({
        role: "user",
        text: payload.text,
        context: decoded,
      }).text,
    ).toBe("Why does this need annual billing instead of monthly?");
  });

  it("gates first-turn context attachment on unstarted non-slash messages", () => {
    const item = makeItem();
    const link: DecisionSideChatLink = {
      environmentId: ENV_ID,
      decisionKey: decisionItemKey(item),
      threadId: THREAD_A,
      item,
      contextInjected: false,
      createdAt: "2026-06-01T10:00:00.000Z",
    };

    expect(shouldAttachDecisionSideChatContext({ link, text: "Why now?", hasStarted: false })).toBe(
      true,
    );
    expect(shouldAttachDecisionSideChatContext({ link, text: "/compact", hasStarted: false })).toBe(
      false,
    );
    expect(shouldAttachDecisionSideChatContext({ link, text: "Why now?", hasStarted: true })).toBe(
      false,
    );
    expect(
      shouldAttachDecisionSideChatContext({
        link: { ...link, contextInjected: true },
        text: "Why now?",
        hasStarted: false,
      }),
    ).toBe(false);
    expect(
      shouldAttachDecisionSideChatContext({ link: null, text: "Why now?", hasStarted: false }),
    ).toBe(false);
  });

  it("maps, updates, removes, and reconciles active decision side-chat links", () => {
    const item = makeItem();
    const key = decisionSideChatKeyForItem(ENV_ID, item);
    const linkA: DecisionSideChatLink = {
      environmentId: ENV_ID,
      decisionKey: decisionItemKey(item),
      threadId: THREAD_A,
      item,
      contextInjected: false,
      createdAt: "2026-06-01T10:00:00.000Z",
    };

    let links = setDecisionSideChatLinkInMap({}, linkA);
    expect(links[key]).toEqual(linkA);
    expect(findDecisionSideChatForThread(links, ENV_ID, THREAD_A)).toEqual(linkA);

    links = updateDecisionSideChatContextInjectedInMap(links, ENV_ID, THREAD_A, true);
    expect(links[key]?.contextInjected).toBe(true);

    // Reconcile drops deleted or archived shells while keeping live ones.
    expect(
      reconcileDecisionSideChatLinks(links, () => ({ archivedAt: null, deletedAt: null })),
    ).toBe(links);
    expect(reconcileDecisionSideChatLinks(links, () => null)).toEqual({});
    expect(
      reconcileDecisionSideChatLinks(links, () => ({
        archivedAt: "2026-06-01T12:00:00.000Z",
        deletedAt: null,
      })),
    ).toEqual({});

    const secondItem = makeItem({ itemId: "dec-2" });
    const linkB: DecisionSideChatLink = {
      environmentId: ENV_ID,
      decisionKey: decisionItemKey(secondItem),
      threadId: THREAD_B,
      item: secondItem,
      contextInjected: false,
      createdAt: "2026-06-01T10:01:00.000Z",
    };
    links = setDecisionSideChatLinkInMap(links, linkB);
    expect(Object.keys(links)).toHaveLength(2);
    links = removeDecisionSideChatByThreadFromMap(links, ENV_ID, THREAD_A);
    expect(findDecisionSideChatForThread(links, ENV_ID, THREAD_A)).toBeNull();
    expect(findDecisionSideChatForThread(links, ENV_ID, THREAD_B)).toEqual(linkB);
    links = removeDecisionSideChatLinkFromMap(links, ENV_ID, decisionItemKey(secondItem));
    expect(links).toEqual({});
  });

  it("builds a light auto-start opening payload with clean visible bubble and hidden context", () => {
    const item = makeItem({
      guard: {
        class: "money",
        specifics: "Wire $1,200 to Vendor LLC acct 998877",
      },
    });
    const payload = buildDecisionSideChatOpeningPayload(item);

    const decoded = decodeMessageContext(payload.context);
    expect(decoded.records).toHaveLength(1);
    expect(decoded.records[0]?.kind).toBe("decision");

    // Visible user bubble stays short and never dumps raw card text or guarded specifics.
    expect(withoutDecisionReferences(payload.text, decoded)).toBe(DECISION_SIDE_CHAT_OPENING_TEXT);
    expect(
      resolveUserMessagePresentation({
        role: "user",
        text: payload.text,
        context: decoded,
      }).text,
    ).toBe("Walk me through this decision.");

    // Provider projection gets the full card context plus the 3–4 line orientation instruction.
    const projected = projectComposerContextForProvider({
      text: payload.text,
      records: decoded.records,
    });
    expect(projected).toContain("Walk me through this decision.");
    expect(projected).toContain('<context kind="decision"');
    expect(projected).toContain("Desk: Billing");
    expect(projected).toContain("Wire $1,200 to Vendor LLC acct 998877");
    expect(projected).toContain(
      "Reply in 3–4 short lines: brief plain-English summary of what this is, what is actually waiting on me, and invite my question or decision.",
    );
  });

  it("builds a quick-note first-turn payload with clean visible user note and hidden decision context", () => {
    const item = makeItem({
      guard: {
        class: "money",
        specifics: "Wire $1,200 to Vendor LLC acct 998877",
      },
    });
    const payload = buildDecisionSideChatNotePayload(
      item,
      "  Check if we already negotiated a 20% discount last quarter.  ",
    );

    const decoded = decodeMessageContext(payload.context);
    expect(decoded.records).toHaveLength(1);
    expect(decoded.records[0]?.kind).toBe("decision");

    expect(withoutDecisionReferences(payload.text, decoded)).toBe(
      "Check if we already negotiated a 20% discount last quarter.",
    );
    expect(
      resolveUserMessagePresentation({
        role: "user",
        text: payload.text,
        context: decoded,
      }).text,
    ).toBe("Check if we already negotiated a 20% discount last quarter.");

    const projected = projectComposerContextForProvider({
      text: payload.text,
      records: decoded.records,
    });
    expect(projected).toContain("Check if we already negotiated a 20% discount last quarter.");
    expect(projected).toContain('<context kind="decision"');
    expect(projected).toContain("Desk: Billing");
    expect(projected).toContain("Wire $1,200 to Vendor LLC acct 998877");
    expect(projected).toContain("Work on the user's note and feedback for this decision.");
  });

  it("derives side-chat working and fresh-reply activity from shell run and visit state", () => {
    expect(resolveDecisionSideChatActivity(null)).toBe("idle");
    expect(
      resolveDecisionSideChatActivity({
        archivedAt: "2026-06-01T10:05:00.000Z",
        deletedAt: null,
        runtime: { status: "running" },
        latestRun: null,
        lastVisitedAt: null,
      }),
    ).toBe("idle");

    expect(
      resolveDecisionSideChatActivity({
        archivedAt: null,
        deletedAt: null,
        runtime: { status: "running" },
        latestRun: { status: "running", completedAt: null },
        lastVisitedAt: null,
      }),
    ).toBe("working");

    // Completed run never visited -> replied.
    expect(
      resolveDecisionSideChatActivity({
        archivedAt: null,
        deletedAt: null,
        runtime: { status: "idle" },
        latestRun: { status: "completed", completedAt: "2026-06-01T10:05:00.000Z" },
        lastVisitedAt: null,
      }),
    ).toBe("replied");

    // Completed run newer than last visit -> replied.
    expect(
      resolveDecisionSideChatActivity({
        archivedAt: null,
        deletedAt: null,
        runtime: { status: "idle" },
        latestRun: { status: "completed", completedAt: "2026-06-01T10:05:00.000Z" },
        lastVisitedAt: "2026-06-01T10:02:00.000Z",
      }),
    ).toBe("replied");

    // Visited at or after completion -> idle.
    expect(
      resolveDecisionSideChatActivity({
        archivedAt: null,
        deletedAt: null,
        runtime: { status: "idle" },
        latestRun: { status: "completed", completedAt: "2026-06-01T10:05:00.000Z" },
        lastVisitedAt: "2026-06-01T10:05:00.000Z",
      }),
    ).toBe("idle");

    // Failed run is not reported as a fresh reply.
    expect(
      resolveDecisionSideChatActivity({
        archivedAt: null,
        deletedAt: null,
        runtime: { status: "failed" },
        latestRun: { status: "failed", completedAt: "2026-06-01T10:05:00.000Z" },
        lastVisitedAt: null,
      }),
    ).toBe("idle");

    // Legacy server without lastVisitedAt only reports replied when completed after wakeAfterAt.
    expect(
      resolveDecisionSideChatActivity(
        {
          archivedAt: null,
          deletedAt: null,
          runtime: { status: "idle" },
          latestRun: { status: "completed", completedAt: "2026-06-01T10:05:00.000Z" },
          lastVisitedAt: undefined,
        },
        { wakeAfterAt: "2026-06-01T10:04:00.000Z" },
      ),
    ).toBe("replied");
    expect(
      resolveDecisionSideChatActivity(
        {
          archivedAt: null,
          deletedAt: null,
          runtime: { status: "idle" },
          latestRun: { status: "completed", completedAt: "2026-06-01T10:03:00.000Z" },
          lastVisitedAt: undefined,
        },
        { wakeAfterAt: "2026-06-01T10:04:00.000Z" },
      ),
    ).toBe("idle");
  });

  it("serializes and parses only minimal non-sensitive link entries and strips guarded specifics", () => {
    const sensitiveItem = makeItem({
      title: "Secret acquisition wire approval",
      body: "Confidential merger body text",
      guard: {
        class: "money",
        specifics: "Transfer $500,000 to Routing 021000021",
      },
    });
    const fullLink: DecisionSideChatLink = {
      environmentId: ENV_ID,
      decisionKey: decisionItemKey(sensitiveItem),
      threadId: THREAD_A,
      item: sensitiveItem,
      contextInjected: true,
      lastNoteSentAt: "2026-06-01T10:02:00.000Z",
      createdAt: "2026-06-01T10:00:00.000Z",
    };

    const raw = serializePersistedDecisionSideChats([fullLink]);
    expect(raw).not.toContain("Secret acquisition");
    expect(raw).not.toContain("Confidential merger");
    expect(raw).not.toContain("Transfer $500,000");
    expect(raw).not.toContain("Routing 021000021");
    expect(raw).not.toContain("contextInjected");
    expect(raw).not.toContain("lastNoteSentAt");

    const parsed = parsePersistedDecisionSideChats(raw);
    expect(parsed).toEqual([
      {
        environmentId: ENV_ID,
        decisionKey: decisionItemKey(sensitiveItem),
        threadId: THREAD_A,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ]);

    // Corrupted or empty payloads fail safe to an empty list.
    expect(parsePersistedDecisionSideChats(null)).toEqual([]);
    expect(parsePersistedDecisionSideChats(undefined)).toEqual([]);
    expect(parsePersistedDecisionSideChats("not json")).toEqual([]);
    expect(parsePersistedDecisionSideChats('{"version":2,"entries":[]}')).toEqual([]);
  });

  it("deduplicates 1:1 and caps persisted entries to the 200 most recent", () => {
    const entries: PersistedDecisionSideChatEntry[] = [];
    for (let i = 0; i < 215; i += 1) {
      const minute = String(i % 60).padStart(2, "0");
      const hour = String(Math.floor(i / 60)).padStart(2, "0");
      entries.push({
        environmentId: ENV_ID,
        decisionKey: `["demo","dec-${i}"]`,
        threadId: ThreadId.make(`thread-${i}`),
        createdAt: `2026-06-01T${hour}:${minute}:00.000Z`,
      });
    }
    // Add an older duplicate for the newest decisionKey to verify newest wins.
    entries.push({
      environmentId: ENV_ID,
      decisionKey: '["demo","dec-214"]',
      threadId: ThreadId.make("thread-stale"),
      createdAt: "2026-05-01T00:00:00.000Z",
    });

    const parsed = parsePersistedDecisionSideChats(serializePersistedDecisionSideChats(entries));
    expect(parsed).toHaveLength(200);
    expect(parsed[0]?.decisionKey).toBe('["demo","dec-214"]');
    expect(parsed[0]?.threadId).toBe(ThreadId.make("thread-214"));
    expect(parsed.at(-1)?.decisionKey).toBe('["demo","dec-15"]');
  });

  it("hydrates persisted entries without overwriting live records and reconciles fresh items", () => {
    const item = makeItem();
    const persisted: PersistedDecisionSideChatEntry = {
      environmentId: ENV_ID,
      decisionKey: decisionItemKey(item),
      threadId: THREAD_A,
      createdAt: "2026-06-01T10:00:00.000Z",
    };

    let records = hydratePersistedDecisionSideChatsInMap({}, [persisted]);
    const key = decisionSideChatKeyForItem(ENV_ID, item);
    expect(records[key]?.item).toBeNull();
    expect(resolveDecisionSideChatLink(records[key])).toBeNull();
    expect(resolveDecisionSideChatLink(records[key], item)?.item).toBe(item);

    // Reconciling live inbox items populates `item` in memory.
    records = reconcileDecisionSideChatItemsInMap(records, ENV_ID, [item]);
    expect(resolveDecisionSideChatLink(records[key])?.item).toBe(item);

    // Re-hydrating does not overwrite existing live records.
    const untouched = hydratePersistedDecisionSideChatsInMap(records, [
      { ...persisted, threadId: THREAD_B },
    ]);
    expect(untouched).toBe(records);
    expect(untouched[key]?.threadId).toBe(THREAD_A);
  });
});
