import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  DECISION_INBOX_ACTIVITY_THREAD_ID,
  projectDecisionInboxAwareness,
} from "@t3tools/shared/agentAwareness";
import {
  makeAggregateState,
  makeLiveActivityState,
  statusForState,
} from "./agentActivityAggregate.ts";
import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import {
  attentionTransitionRows,
  terminalTransitionRows,
  shouldAlertForActivity,
} from "./agentActivityAlerts.ts";
import { notificationForActivity } from "./agentActivityPayloads.ts";
import { androidActivityData, fitFcmData } from "./fcmPayloads.ts";

type DecisionInboxItem = Parameters<typeof projectDecisionInboxAwareness>[0]["items"][number];

const state: RelayAgentActivityState = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "Model",
  headline: "Working",
  phase: "running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/threads/env/thread",
};
const preferences = {
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};
const aggregate = (states: RelayAgentActivityState[]) =>
  makeAggregateState({ activeStates: states, terminalState: null, nowMs: 0 })!;

describe("shared agent activity policy", () => {
  it.each(["waiting_for_approval"] as const)(
    "keeps an older %s ahead of five running rows",
    (phase) => {
      const running = Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`running-${i}`),
      }));
      const waiting = { ...state, phase, updatedAt: "1969-12-31T23:59:00.000Z" };
      const next = aggregate([...running, waiting]);
      expect(next.activities[0]?.threadId).toBe(state.threadId);
      expect(next.activeCount).toBe(6);
      expect(next.activities).toHaveLength(5);
      expect(
        attentionTransitionRows({
          previousAggregate: aggregate(running),
          nextAggregate: next,
          preferences,
        }),
      ).toMatchObject([{ threadId: state.threadId }]);
    },
  );

  it("allows fresh unobserved completions for events, but not reconciliation or repeats", () => {
    const previousAggregate = aggregate([
      { ...state, threadId: ThreadId.make("old"), phase: "completed" },
    ]);
    const nextAggregate = aggregate([{ ...state, phase: "completed" }]);
    const input = { previousAggregate, nextAggregate, preferences, nowMs: 0 };
    expect(terminalTransitionRows(input)).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true })).toHaveLength(1);
    expect(
      terminalTransitionRows({
        ...input,
        includeUnobserved: true,
        previousAggregate: nextAggregate,
      }),
    ).toEqual([]);
    expect(terminalTransitionRows({ ...input, includeUnobserved: true, nowMs: 180_000 })).toEqual(
      [],
    );
  });

  it("shows only waits on the iOS card, urgent decisions first, and no card for working agents", () => {
    const row = (threadId: string, overrides: Partial<RelayAgentActivityState> = {}) => ({
      ...state,
      threadId: ThreadId.make(threadId),
      ...overrides,
    });
    const quiet = [row("a"), row("b", { phase: "starting" }), row("c", { phase: "completed" })];
    expect(makeLiveActivityState({ activeStates: quiet, nowMs: 0 })).toBeNull();

    const approval = row("approval", { phase: "waiting_for_approval", threadTitle: "Deploy" });
    const inbox = row("decision-inbox", {
      phase: "waiting_for_input",
      headline: "2 urgent",
      threadTitle: "Approve the quote",
      deepLink: "/threads/env/home?view=inbox",
    });
    expect(
      makeLiveActivityState({ activeStates: [...quiet, approval, inbox], nowMs: 0 }),
    ).toMatchObject({
      activeCount: 2,
      subtitle: "2 urgent · Approve the quote",
      activities: [
        { status: "2 urgent", deepLink: "/threads/env/home?view=inbox" },
        { status: "Approval", threadTitle: "Deploy", deepLink: "/threads/env/thread" },
      ],
    });
  });

  it("keeps projected decision inbox Live Activity, alerts, and push payloads count-only and pinned first", () => {
    const decisionItem = (
      overrides: Partial<DecisionInboxItem> & { readonly itemId: string },
    ): DecisionInboxItem => ({
      project: `proj-${overrides.itemId}`,
      kind: "approval",
      title: `title-${overrides.itemId}`,
      why: `why-${overrides.itemId}`,
      body: `body-${overrides.itemId}`,
      choices: [
        {
          key: "action",
          label: `choice-axis-${overrides.itemId}`,
          suggest: "approve",
          options: [
            {
              id: "approve",
              label: `option-approve-${overrides.itemId}`,
              outcome: `outcome-approve-${overrides.itemId}`,
            },
          ],
        },
      ],
      refs: [],
      createdAt: "1970-01-01T00:00:00.000Z",
      urgency: "now",
      status: "open",
      ...overrides,
    });

    const items: ReadonlyArray<DecisionInboxItem> = [
      decisionItem({
        itemId: "urgent-1",
        project: "SENSITIVE_PROJECT_ALPHA",
        title: "SENSITIVE_TITLE_WIRE_TRANSFER",
        why: "SENSITIVE_WHY_VENDOR_DEADLINE",
        body: "SENSITIVE_BODY_ACCOUNT_DETAILS",
        choices: [
          {
            key: "decision",
            label: "SENSITIVE_CHOICE_RELEASE_FUNDS",
            suggest: "send",
            options: [
              {
                id: "send",
                label: "SENSITIVE_OPTION_APPROVE_NOW",
                outcome: "SENSITIVE_OUTCOME_WIRE_SENT",
              },
            ],
          },
        ],
      }),
      decisionItem({
        itemId: "urgent-2",
        project: "SENSITIVE_PROJECT_BETA",
        title: "SENSITIVE_TITLE_CONTRACT_TERM",
        why: "SENSITIVE_WHY_LEGAL_SIGN_OFF",
        body: "SENSITIVE_BODY_CLAUSE_SEVEN",
        choices: [
          {
            key: "sign",
            label: "SENSITIVE_CHOICE_SIGN_AGREEMENT",
            suggest: "",
            options: [
              {
                id: "yes",
                label: "SENSITIVE_OPTION_COUNTERSIGN",
                outcome: "SENSITIVE_OUTCOME_SIGNED",
              },
            ],
          },
        ],
      }),
      decisionItem({
        itemId: "today-1",
        urgency: "today",
        project: "SENSITIVE_PROJECT_TODAY",
        title: "SENSITIVE_TITLE_NON_URGENT",
        why: "SENSITIVE_WHY_NON_URGENT",
        body: "SENSITIVE_BODY_NON_URGENT",
      }),
      decisionItem({
        itemId: "answered-1",
        status: "answered",
        project: "SENSITIVE_PROJECT_ANSWERED",
        title: "SENSITIVE_TITLE_ALREADY_ANSWERED",
        why: "SENSITIVE_WHY_ALREADY_ANSWERED",
        body: "SENSITIVE_BODY_ALREADY_ANSWERED",
      }),
    ];

    const inboxState = projectDecisionInboxAwareness({
      environmentId: state.environmentId,
      homeThreadId: ThreadId.make("home"),
      items,
      updatedAt: state.updatedAt,
    });
    expect(inboxState).not.toBeNull();

    const running: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("running-thread"),
      phase: "running",
      threadTitle: "Background indexing",
    };
    const approval: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("approval-thread"),
      phase: "waiting_for_approval",
      threadTitle: "Deploy release",
      deepLink: "/threads/env/approval-thread",
    };

    const previousLiveActivity = makeLiveActivityState({
      activeStates: [running, approval],
      nowMs: 0,
    });
    const liveActivity = makeLiveActivityState({
      activeStates: [running, approval, inboxState!],
      nowMs: 0,
    });
    expect(liveActivity).toMatchObject({
      activeCount: 2,
      subtitle: "2 urgent · 2 decisions waiting",
      activities: [
        {
          threadId: DECISION_INBOX_ACTIVITY_THREAD_ID,
          status: "2 urgent",
          threadTitle: "2 decisions waiting",
          deepLink: "/threads/env/home?view=inbox",
        },
        {
          threadId: approval.threadId,
          status: "Approval",
          threadTitle: "Deploy release",
          deepLink: "/threads/env/approval-thread",
        },
      ],
    });

    const alert = AgentActivityAlerts.alertForAttentionTransition({
      previousAggregate: previousLiveActivity,
      nextAggregate: liveActivity!,
      preferences,
    });
    expect(alert).toEqual({
      title: "2 decisions waiting",
      body: "2 urgent: Inbox",
    });

    const notification = notificationForActivity({
      ...inboxState!,
      status: statusForState(inboxState!),
    });
    expect(notification).toMatchObject({
      title: "2 decisions waiting",
      body: "2 urgent: Inbox",
      threadId: DECISION_INBOX_ACTIVITY_THREAD_ID,
      deepLink: "/threads/env/home?view=inbox",
    });

    const sensitiveStrings = items.flatMap((item) => [
      item.title,
      item.why,
      item.body,
      item.project,
      ...item.choices.flatMap((choice) => [
        choice.label,
        ...choice.options.flatMap((option) => [option.label, option.outcome]),
      ]),
    ]);
    const serializedPayloads = [
      JSON.stringify(liveActivity),
      JSON.stringify(alert),
      JSON.stringify(notification),
    ];
    for (const payload of serializedPayloads) {
      for (const secret of sensitiveStrings) {
        expect(payload).not.toContain(secret);
      }
    }
  });

  it("checks current permission, event preferences, and freshness together", () => {
    const input = { ...state, phase: "completed" as const, preferences, nowMs: 0 };
    expect(shouldAlertForActivity(input)).toBe(true);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notificationsEnabled: false },
      }),
    ).toBe(false);
    expect(
      shouldAlertForActivity({
        ...input,
        preferences: { ...preferences, notifyOnCompletion: false },
      }),
    ).toBe(false);
    expect(shouldAlertForActivity({ ...input, nowMs: 180_000 })).toBe(false);
  });

  const hourMs = 60 * 60 * 1_000;

  it("drops expired rows from the aggregate", () => {
    const fresh: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-fresh"),
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state, fresh],
      terminalState: null,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.activities).toMatchObject([{ threadId: "thread-fresh" }]);
  });

  it("still reports the terminal state when active rows have expired", () => {
    const terminalState: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T03:00:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [state],
      terminalState,
      nowMs: 3 * hourMs,
    });
    expect(next?.activeCount).toBe(0);
    expect(next?.activities).toMatchObject([{ phase: "completed" }]);
  });

  it("keeps a recently finished thread visible as Done beside active agents", () => {
    const active: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-active"),
      updatedAt: "1970-01-01T00:58:00.000Z",
    };
    const justCompleted: RelayAgentActivityState = {
      ...state,
      threadId: ThreadId.make("thread-done"),
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [active, justCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next?.activeCount).toBe(1);
    expect(next?.subtitle).toBe("Agent work in progress");
    expect(next?.activities).toMatchObject([
      { threadId: "thread-active", phase: "running" },
      { threadId: "thread-done", phase: "completed", status: "Done" },
    ]);
    expect(next?.updatedAt).toBe("1970-01-01T00:59:00.000Z");
  });

  it("keeps showing recently finished work when nothing is active and expires it after 15 minutes", () => {
    const lingeringCompleted: RelayAgentActivityState = {
      ...state,
      phase: "completed",
      updatedAt: "1970-01-01T00:59:00.000Z",
    };
    const next = makeAggregateState({
      activeStates: [lingeringCompleted],
      terminalState: null,
      nowMs: hourMs,
    });
    expect(next).toMatchObject({
      activeCount: 0,
      subtitle: "Agent work completed",
      activities: [{ phase: "completed", status: "Done" }],
    });
    expect(
      makeAggregateState({
        activeStates: [{ ...lingeringCompleted, updatedAt: "1970-01-01T00:44:00.000Z" }],
        terminalState: null,
        nowMs: hourMs,
      }),
    ).toBeNull();
  });

  it("alerts on attention transitions, staying silent without a baseline", () => {
    const base = aggregate([state]);
    const attentionRow = {
      ...base.activities[0]!,
      threadId: ThreadId.make("thread-2"),
      threadTitle: "Blocked thread",
      phase: "waiting_for_approval" as const,
      status: "Approval",
    };
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: base,
        nextAggregate: { ...base, activeCount: 2, activities: [...base.activities, attentionRow] },
        preferences,
      }),
    ).toEqual({ title: "Blocked thread", body: "Approval: Project" });
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: null,
        nextAggregate: { ...base, activities: [attentionRow] },
        preferences,
      }),
    ).toBeNull();
  });

  it("fits five Unicode rows and a grouped alert in the FCM budget without corrupting text or routes", () => {
    const longTitle = '🤖漢字"\\'.repeat(30);
    const fiveRows = aggregate(
      Array.from({ length: 5 }, (_, i) => ({
        ...state,
        threadId: ThreadId.make(`thread-${i}`),
        threadTitle: longTitle,
        projectTitle: longTitle,
      })),
    );
    const data = fitFcmData({
      ...androidActivityData(fiveRows),
      t3_kind: "agent_activity",
      device_id: "d".repeat(128),
      user_id: "u".repeat(128),
      updated_at: "1788780000000",
      alert_id: "a".repeat(64),
      alert_title: "5 agents finished",
      alert_body: Array(5).fill(longTitle).join(", "),
      alert_path: "/threads/env/thread",
    });
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3800);
    expect(data.alert_path).toBe("/threads/env/thread");
    expect(data.activity_path).toBe("/threads/env/thread");
    expect(data.alert_id).toBe("a".repeat(64));
    expect(data.activity_line_4).toContain("Working\t");
    for (const value of Object.values(data)) {
      expect(new TextDecoder().decode(new TextEncoder().encode(value))).toBe(value);
    }
  });
});
