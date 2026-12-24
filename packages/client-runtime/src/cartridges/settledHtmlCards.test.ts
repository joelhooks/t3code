import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_PERSISTED_SETTLED_HTML_CARDS,
  findSettledHtmlCard,
  hydrateSettledHtmlCardsInMap,
  parseSettledHtmlCards,
  recordSettledHtmlCardInMap,
  serializeSettledHtmlCards,
  toHtmlRenderSettledState,
  type SettledHtmlCardEntry,
} from "./settledHtmlCards.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const thread1 = ThreadId.make("thread-1");
const thread2 = ThreadId.make("thread-2");

describe("settledHtmlCards", () => {
  it("round-trips persisted entries while stripping any extra prose or invalid identifiers", () => {
    const raw = serializeSettledHtmlCards([
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
        cardId: "card_1:approve",
        actionId: "btn-approve",
        actionKind: "approve",
        sentAt: "2026-12-23T18:00:00.000Z",
        ...({ text: "Sensitive approval message body", draft: "secret" } as Record<
          string,
          unknown
        >),
      },
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-2.html",
        cardId: "free prose should be dropped",
        actionId: "bad id with spaces",
        actionKind: "invalid-kind" as NonNullable<SettledHtmlCardEntry["actionKind"]>,
        sentAt: "2026-12-23T18:05:00.000Z",
      },
    ]);

    expect(raw).not.toContain("Sensitive approval message body");
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("free prose");

    const parsed = parseSettledHtmlCards(raw);
    expect(parsed).toEqual([
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-2.html",
        sentAt: "2026-12-23T18:05:00.000Z",
      },
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
        cardId: "card_1:approve",
        actionId: "btn-approve",
        actionKind: "approve",
        sentAt: "2026-12-23T18:00:00.000Z",
      },
    ]);
  });

  it("ignores malformed JSON, unknown versions, and invalid entries without dropping valid ones", () => {
    expect(parseSettledHtmlCards(null)).toEqual([]);
    expect(parseSettledHtmlCards("{not-json")).toEqual([]);
    expect(parseSettledHtmlCards(JSON.stringify({ version: 2, entries: [] }))).toEqual([]);
    const mixed = JSON.stringify({
      version: 1,
      entries: [
        { bad: true },
        {
          environmentId: "env-a",
          threadId: "thread-1",
          attachmentId: "   ",
          sentAt: "2026-12-23T18:00:00.000Z",
        },
        {
          environmentId: "env-a",
          threadId: "thread-1",
          attachmentId: "att-valid.html",
          cardId: "card-1",
          actionId: "ok",
          actionKind: "send",
          sentAt: "2026-12-23T18:01:00.000Z",
        },
      ],
    });
    expect(parseSettledHtmlCards(mixed)).toEqual([
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-valid.html",
        cardId: "card-1",
        actionId: "ok",
        actionKind: "send",
        sentAt: "2026-12-23T18:01:00.000Z",
      },
    ]);
  });

  it("enforces the 500-entry LRU bound keeping the newest entries in both map and codec", () => {
    const entries: SettledHtmlCardEntry[] = [];
    for (let index = 0; index < MAX_PERSISTED_SETTLED_HTML_CARDS + 25; index += 1) {
      const hours = String(Math.floor(index / 3600)).padStart(2, "0");
      const minutes = String(Math.floor((index % 3600) / 60)).padStart(2, "0");
      const seconds = String(index % 60).padStart(2, "0");
      entries.push({
        environmentId: envA,
        threadId: thread1,
        attachmentId: `att-${index}.html`,
        cardId: `card-${index}`,
        actionKind: "approve",
        sentAt: `2026-12-01T${hours}:${minutes}:${seconds}.000Z`,
      });
    }

    const parsed = parseSettledHtmlCards(serializeSettledHtmlCards(entries));
    expect(parsed).toHaveLength(MAX_PERSISTED_SETTLED_HTML_CARDS);
    expect(parsed[0]?.attachmentId).toBe(`att-${MAX_PERSISTED_SETTLED_HTML_CARDS + 24}.html`);
    expect(parsed.at(-1)?.attachmentId).toBe("att-25.html");

    let map = hydrateSettledHtmlCardsInMap({}, entries.slice(0, MAX_PERSISTED_SETTLED_HTML_CARDS));
    expect(Object.keys(map)).toHaveLength(MAX_PERSISTED_SETTLED_HTML_CARDS);
    map = recordSettledHtmlCardInMap(map, entries[MAX_PERSISTED_SETTLED_HTML_CARDS]!);
    expect(Object.keys(map)).toHaveLength(MAX_PERSISTED_SETTLED_HTML_CARDS);
    expect(
      findSettledHtmlCard(map, {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-0.html",
      }),
    ).toBeNull();
    expect(
      findSettledHtmlCard(map, {
        environmentId: envA,
        threadId: thread1,
        attachmentId: `att-${MAX_PERSISTED_SETTLED_HTML_CARDS}.html`,
      })?.cardId,
    ).toBe(`card-${MAX_PERSISTED_SETTLED_HTML_CARDS}`);
  });

  it("looks up by (environmentId, threadId, attachmentId) first, then falls back to cardId within the same thread", () => {
    let map = recordSettledHtmlCardInMap(
      {},
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
        cardId: "shared-card",
        actionId: "approve-1",
        actionKind: "approve",
        sentAt: "2026-12-23T18:00:00.000Z",
      },
    );
    map = recordSettledHtmlCardInMap(map, {
      environmentId: envA,
      threadId: thread1,
      attachmentId: "att-2.html",
      cardId: "shared-card",
      actionId: "reject-2",
      actionKind: "reject",
      sentAt: "2026-12-23T18:10:00.000Z",
    });

    // Direct attachmentId lookup wins even when a newer entry shares cardId.
    const byAttachment = findSettledHtmlCard(map, {
      environmentId: envA,
      threadId: thread1,
      attachmentId: "att-1.html",
      cardId: "shared-card",
    });
    expect(byAttachment?.actionId).toBe("approve-1");

    // Fallback by cardId finds the newest entry in the same (environmentId, threadId).
    const byCardFallback = findSettledHtmlCard(map, {
      environmentId: envA,
      threadId: thread1,
      attachmentId: "att-other.html",
      cardId: "shared-card",
    });
    expect(byCardFallback?.attachmentId).toBe("att-2.html");
    expect(byCardFallback?.actionId).toBe("reject-2");

    // Scoped strictly by environmentId and threadId.
    expect(
      findSettledHtmlCard(map, {
        environmentId: envA,
        threadId: thread2,
        cardId: "shared-card",
      }),
    ).toBeNull();
    expect(
      findSettledHtmlCard(map, {
        environmentId: envB,
        threadId: thread1,
        attachmentId: "att-1.html",
        cardId: "shared-card",
      }),
    ).toBeNull();

    expect(toHtmlRenderSettledState(byAttachment!)).toEqual({
      cardId: "shared-card",
      actionId: "approve-1",
      actionKind: "approve",
      sentAt: "2026-12-23T18:00:00.000Z",
    });
  });

  it("keeps newer in-memory records when hydrating older persisted entries", () => {
    const inMemory = recordSettledHtmlCardInMap(
      {},
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
        actionId: "new-action",
        sentAt: "2026-12-23T19:00:00.000Z",
      },
    );
    const merged = hydrateSettledHtmlCardsInMap(inMemory, [
      {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
        actionId: "old-action",
        sentAt: "2026-12-23T18:00:00.000Z",
      },
    ]);
    expect(merged).toBe(inMemory);
    expect(
      findSettledHtmlCard(merged, {
        environmentId: envA,
        threadId: thread1,
        attachmentId: "att-1.html",
      })?.actionId,
    ).toBe("new-action");
  });
});
