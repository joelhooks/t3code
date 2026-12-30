import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import { RegistryContext } from "@effect/atom-react";
import { AuthStandardClientScopes, type AuthSessionState } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { InlineDecisionCard } from "./DecisionCard";
import { environmentSession } from "~/state/session";
import { decisionInboxCommands } from "./useDecisionInbox";
import { hashDecisionChoices, hashDecisionContent } from "@t3tools/shared/decisionInbox";
import { withDecisionStatus } from "@t3tools/client-runtime/cartridges";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { act, render } from "../../../test/render";
import { DecisionInboxPanel } from "./DecisionInboxPanel";
import { applyDecisionInboxResponse } from "./decisionInboxStore";

const environmentId = EnvironmentId.make("test-inbox");

const session: AuthSessionState = {
  authenticated: true,
  scopes: AuthStandardClientScopes,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
};

it("shares picks, inline submission and Undo with the Inbox across live updates", async () => {
  const environmentId = EnvironmentId.make("inline-answer");
  const thread = { environmentId, threadId: ThreadId.make("chat") };
  const decision = { project: "app", itemId: "release" };
  const item: DecisionInboxItem = {
    ...decision,
    cardRevision: 1,
    kind: "decision",
    urgency: "now",
    status: "open",
    createdAt: "2026-01-01T00:00:00Z",
    refs: [],
    title: "Ship?",
    why: "",
    body: "",
    choices: [
      {
        key: "ship",
        label: "Ship?",
        suggest: "",
        options: [{ id: "go", label: "Ship now", outcome: "" }],
      },
    ],
  };
  const open: DecisionInboxListResponse = {
    source: "file",
    observedAt: null,
    counts: { now: 1, today: 0, later: 0, total: 1 },
    items: [item],
  };
  const reopened = { ...item, cardRevision: 2 };
  const closed = withDecisionStatus(open, item, "answered");
  const live = Atom.make(AsyncResult.success(open));
  using _clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(item.createdAt));
  using _live = vi.spyOn(serverEnvironment, "decisionInboxLive").mockReturnValue(live);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentPresentations.connectionPhaseAtom(environmentId), "connected"),
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using defer = vi.spyOn(decisionInboxCommands.defer, "run").mockImplementation(() => {
    registry.set(
      live,
      AsyncResult.success(withDecisionStatus(registry.get(live).value, item, "deferred")),
    );
    return Effect.succeed({
      ok: true,
      itemId: item.itemId,
      status: "deferred",
      recordedAt: item.createdAt,
    });
  });
  using answer = vi.spyOn(decisionInboxCommands.answer, "run").mockImplementation(() => {
    registry.set(
      live,
      AsyncResult.success(withDecisionStatus(registry.get(live).value, item, "answered")),
    );
    return Effect.succeed({
      ok: true,
      itemId: item.itemId,
      recordedAt: item.createdAt,
      submissionKey: "accepted",
      undoUntil: "2026-01-01T00:00:10Z",
    });
  });
  using undo = vi.spyOn(decisionInboxCommands.undo, "run").mockImplementation(() => {
    registry.set(live, AsyncResult.success({ ...open, items: [reopened] }));
    return Effect.succeed({
      ok: true,
      itemId: item.itemId,
      status: "open",
      recordedAt: item.createdAt,
    });
  });
  using _list = vi
    .spyOn(decisionInboxCommands.list, "run")
    .mockImplementation(() => Effect.succeed(registry.get(live).value));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <section aria-label="Chat">
        <InlineDecisionCard thread={thread} decision={decision} visibility="local" canOperate />
      </section>
      <section aria-label="Fork">
        <InlineDecisionCard
          thread={{ ...thread, threadId: ThreadId.make("fork") }}
          decision={decision}
          visibility="inherited"
          canOperate
        />
      </section>
      <DecisionInboxPanel environmentId={environmentId} onPullIntoChat={() => {}} />
    </RegistryContext.Provider>,
  );
  const chat = screen.getByRole("region", { name: "Chat" });
  const panel = screen.getByRole("region", { name: "Decision inbox" });
  const fork = screen.getByRole("region", { name: "Fork" });
  const jump = fork.getByRole("button", { name: "Open in Inbox" });
  await expect.element(jump).toBeVisible();
  await expect.element(fork.getByText("Waiting")).toBeVisible();
  await expect.element(fork.getByRole("heading", { name: item.title })).toBeVisible();
  expect(fork.element().querySelectorAll("button")).toHaveLength(1);
  expect(fork.element().querySelector('[role="radio"]')).toBeNull();
  const confirm = chat.getByRole("button", { name: "Confirm" });
  await expect.element(confirm).toBeDisabled();
  await panel.getByText("Ship now").click();
  await expect.element(confirm).toBeEnabled();
  const later = chat.getByRole("button", { name: "Later" });
  await later.click();
  await expect.element(chat.getByText("Deferred")).toBeVisible();
  await expect.element(later).toBeDisabled();
  expect(defer.mock.calls[0]?.[1]).toEqual({ environmentId, input: decision });
  await expect.element(fork.getByText("Deferred")).toBeVisible();
  await expect.element(panel.getByRole("heading", { name: item.title })).toBeVisible();
  await expect.element(confirm).toBeEnabled();
  await chat.getByText("Ship now").click();
  await confirm.click();
  await expect.element(chat.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect.element(fork.getByText("Answered")).toBeVisible();
  await expect.element(jump).toBeVisible();
  expect(fork.element().querySelectorAll("button")).toHaveLength(1);
  expect(answer.mock.calls[0]?.[1]).toMatchObject({
    environmentId,
    input: {
      ...decision,
      threadId: thread.threadId,
      cardRevision: 1,
      values: { ship: "go" },
      choicesHash: hashDecisionChoices(item.choices),
      contentDigest: hashDecisionContent(item),
    },
  });
  await expect.element(panel.getByText("No decisions waiting")).toBeVisible();
  await chat.getByRole("button", { name: "Undo" }).click();
  await expect.element(confirm).toBeDisabled();
  expect(undo.mock.calls[0]?.[1]).toEqual({
    environmentId,
    input: { ...decision, submissionKey: "accepted" },
  });
  await expect.element(panel.getByRole("button", { name: "Confirm" })).toBeDisabled();
  await act(() => registry.set(live, AsyncResult.success({ ...closed, items: [] })));
  await expect.element(chat.getByText("No longer waiting")).toBeVisible();
  await expect.element(fork.getByText("No longer waiting")).toBeVisible();
  await expect.element(jump).toBeVisible();
  await expect.element(panel.getByText("No decisions waiting")).toBeVisible();
  await act(() => registry.set(live, AsyncResult.success(closed)));
  await expect.element(chat.getByText("Answered")).toBeVisible();
  await expect.element(chat.getByText(item.title)).toBeVisible();
  const other = { ...item, itemId: "other", title: "Another decision" };
  await act(() =>
    registry.set(
      live,
      AsyncResult.success({
        ...open,
        items: [reopened, other],
        counts: { now: 2, today: 0, later: 0, total: 2 },
      }),
    ),
  );
  await expect.element(confirm).toBeDisabled();
  await panel.getByText(other.title).click();
  await later.click();
  await expect.element(chat.getByText("Deferred")).toBeVisible();
  await expect.element(panel.getByRole("heading", { name: other.title })).toBeVisible();
  await chat.getByText("Ship now").click();
  await expect.element(confirm).toBeEnabled();
  await confirm.click();
  await expect.element(chat.getByRole("button", { name: "Undo" })).toBeVisible();
  expect(answer.mock.calls[1]?.[1]).toMatchObject({
    environmentId,
    input: { ...decision, cardRevision: 2, values: { ship: "go" } },
  });
  expect(answer.mock.calls[1]?.[1].input.submissionKey).not.toBe(
    answer.mock.calls[0]?.[1].input.submissionKey,
  );
});

it("offers only the exact Inbox jump for a live guarded chat card", async () => {
  const thread = { environmentId, threadId: ThreadId.make("chat") };
  const decision = { project: "billing", itemId: "same" };
  const specifics = "  Sign {{exactly}}\n  as written.  ";
  const item: DecisionInboxItem = {
    ...decision,
    kind: "approval",
    urgency: "later",
    status: "open",
    createdAt: "2026-01-01T00:00:00Z",
    refs: [],
    title: "Sign?",
    why: "",
    body: "",
    guard: { class: "signature", specifics },
    choices: [
      {
        key: "signature",
        label: "Action",
        suggest: "",
        options: [{ id: "sign", label: "Sign now", outcome: "" }],
      },
    ],
  };
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentPresentations.connectionPhaseAtom(environmentId), "connected"),
      Atom.initialValue(
        serverEnvironment.decisionInboxLive({ environmentId, input: undefined }),
        AsyncResult.success({
          source: "file",
          observedAt: null,
          counts: { now: 0, today: 0, later: 2, total: 2 },
          items: [{ ...item, project: "other", title: "Wrong" }, item],
        }),
      ),
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <InlineDecisionCard thread={thread} decision={decision} visibility="local" canOperate />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("heading", { name: "Sign?" })).toBeVisible();
  expect(screen.getByLabelText("Exact terms").element().textContent).toBe(specifics);
  expect(screen.container.querySelectorAll("button")).toHaveLength(1);
  expect(screen.container.querySelector('[role="radio"]')).toBeNull();
  expect(screen.container.textContent).not.toContain("Sign now");
  await screen.getByRole("button", { name: "Open in Inbox" }).click();
  expect(decodeURIComponent(screen.router!.state.location.pathname)).toBe(
    '/inbox/test-inbox/["billing","same"]',
  );
});

it("keeps guarded terms separate from display copy and invalidates a pick when they change", async () => {
  const specifics = ["Hello {{Chris}},", "One", "Two", "Three", "Four", "Five"].join("\n");
  const approval: DecisionInboxItem = {
    project: "demo",
    itemId: "one",
    kind: "approval",
    urgency: "now",
    status: "open",
    createdAt: "2026-01-01T00:00:00Z",
    refs: [],
    title: "Send to {{Chris}}?",
    why: "Requested by {{Emil}}. " + "Please review before sending. ".repeat(20),
    statusSummary: "Waiting on {{Chris}}",
    facts: [{ k: "From", v: "{{Emil}}" }],
    body: "Exact text in the draft.",
    choices: [
      {
        key: "action",
        label: "Send?",
        suggest: "send",
        options: [
          { id: "send", label: "Send as written", outcome: "" },
          { id: "hold", label: "Hold", outcome: "" },
        ],
      },
    ],
  };
  const show = (item: DecisionInboxItem) =>
    applyDecisionInboxResponse(environmentId, {
      source: "file",
      items: [item],
      observedAt: null,
      counts: { now: 1, today: 0, later: 0, total: 1 },
    });
  show({ ...approval, guard: { class: "outward", specifics } });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <DecisionInboxPanel environmentId={environmentId} onPullIntoChat={() => {}} />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("button", { name: /Send to Chris/ })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Send to Chris?" })).toBeVisible();
  const lead = screen.getByText(/^Requested by Emil\./);
  await expect.element(lead).toBeVisible();
  await screen.getByRole("button", { name: "More", exact: true }).click();
  expect(lead.element().clientHeight).toBe(lead.element().scrollHeight);
  await screen.getByRole("button", { name: "Show less" }).click();
  expect(lead.element().clientHeight).toBeLessThan(lead.element().scrollHeight);
  const context = screen.getByRole("button", { name: "Full context" });
  await expect.element(context).toHaveAttribute("aria-expanded", "false");
  const terms = screen.getByLabelText("Exact terms");
  expect(terms.element().textContent).toBe(specifics);
  const send = screen.getByText("Send as written");
  expect(terms.element().compareDocumentPosition(send.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const expand = screen.getByRole("button", { name: "Show all (6 lines)" });
  await expand.click();
  expect(terms.element().clientHeight).toBe(terms.element().scrollHeight);
  await screen.getByRole("button", { name: "Show less" }).click();
  await expect.element(expand).toBeVisible();
  await context.click();
  await expect.element(screen.getByText("Waiting on Chris")).toBeVisible();
  await expect.element(screen.getByRole("cell", { name: "Emil" })).toBeVisible();
  await context.click();
  const confirm = screen.getByRole("button", { name: "Confirm" });
  await expect.element(confirm).toBeDisabled();
  await send.click();
  await expect.element(confirm).toBeEnabled();
  await act(() => show({ ...approval, guard: { class: "outward", specifics: "Hello Chris," } }));
  await expect.element(confirm).toBeDisabled();
  await expect.element(terms).toHaveTextContent("Hello Chris,");
  await act(() => show(approval));
  const read = screen.getByRole("button", { name: "Read the exact text" });
  await expect.element(read).toHaveAttribute("aria-expanded", "false");
  await read.click();
  await expect.element(screen.getByText(approval.body)).toBeVisible();
});
