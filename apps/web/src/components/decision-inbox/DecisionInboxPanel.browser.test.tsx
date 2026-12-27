import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import { RegistryContext } from "@effect/atom-react";
import { AuthStandardClientScopes, type AuthSessionState } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { environmentSession } from "~/state/session";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { act, render } from "../../../test/render";
import { DecisionInboxPanel } from "./DecisionInboxPanel";
import { applyDecisionInboxResponse } from "./decisionInboxStore";

const environmentId = EnvironmentId.make("test-inbox");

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
