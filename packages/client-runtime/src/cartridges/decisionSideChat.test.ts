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
  decisionSideChatKeyForItem,
  findDecisionSideChatForThread,
  reconcileDecisionSideChatLinks,
  removeDecisionSideChatByThreadFromMap,
  removeDecisionSideChatLinkFromMap,
  setDecisionSideChatLinkInMap,
  shouldAttachDecisionSideChatContext,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatLink,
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
});
