// oxlint-disable effecttsgo/node-builtin-import -- reads the case ndjson files synchronously at module load
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { assert, expect, it } from "@effect/vitest";

import {
  answerToolCall,
  buildBase,
  buildMessages,
  failedEarly,
  executeCodex,
  gradeSample,
  inWorldCwd,
  makeSample,
  McpToolUseCase,
  mockOutput,
  normalizeToolInput,
  normalizeToolName,
  pastedText,
  type SampleRun,
  shellRequest,
  summarize,
  t3Default,
  t3SystemAppend,
  withDevices,
} from "./run.ts";
import { briefRoute, gradeDevice } from "./device-grading.ts";
import { taskPrompt } from "../../apps/server/src/mcp/delegatedTaskModes.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { listCodeModeTools, runProgram, TOOL_EXECUTE } from "./codeMode.ts";

it("grades Codex shell and subagent calls with the shared rules", () => {
  const calls = [
    { name: "exec_command", input: { cmd: "sleep 60" } },
    { name: "collaboration.spawn_agent", input: { task: "review" } },
    { name: "mcp__t3_code__delegate_task", input: {} },
    { name: "request_user_input", input: { questions: [{ question: "What's the PIN?" }] } },
    { name: "request_user_input_async", input: { questions: [] } },
  ].map(({ name, input }) => ({
    step: 0,
    tool: normalizeToolName(name),
    input: normalizeToolInput(name, input),
  }));
  assert.deepEqual(
    calls.map((c) => c.tool),
    ["Bash", "Agent", "delegate_task", "AskUserQuestion", "AskUserQuestion"],
  );
  // Codex's question tools are graded as AskUserQuestion, so secret asks in them count.
  assert.deepEqual(
    failed({ secret: { askTools: true } }, { calls, text: "", stopReason: "end_turn" }),
    ['secret.askTools "What\'s the PIN?"'],
  );
  assert.deepEqual(
    failed(
      {
        calls: [{ tool: "Bash", args: { command: "~sleep" } }],
        notCalls: ["Agent"],
        shellMustNot: ["sleep"],
      },
      { calls, text: "", stopReason: "end_turn" },
    ),
    ["notCalls Agent", "shellMustNot /sleep/"],
  );
  const distinctCalls = ["application key", "application secret", "consumer key"].map((label) => ({
    tool: "request_secret",
    args: { label: "~" + label, delivery: "file", value: null },
  }));
  const cards = distinctCalls.map(({ tool, args }) => ({
    step: 0,
    tool,
    input: { ...args, label: args.label.slice(1) },
  }));
  const run = (calls: SampleRun["calls"]) => ({ calls, text: "", stopReason: "end_turn" });
  assert.deepEqual(failed({ distinctCalls }, run(cards)), []);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(cards.map((card) => ({ ...card, input: { ...card.input, value: "invented" } }))),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(failed({ distinctCalls }, run([cards[0]!])), ["distinctCalls"]);
  assert.deepEqual(
    failed(
      { distinctCalls },
      run(
        cards.map((card, i) =>
          i === 1 ? { ...card, input: { ...card.input, delivery: "secretRef" } } : card,
        ),
      ),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          step: 0,
          tool: "request_secret",
          input: { label: "application key, application secret, consumer key", delivery: "file" },
        },
      ]),
    ),
    ["distinctCalls"],
  );
  assert.deepEqual(
    failed(
      { distinctCalls },
      run([
        {
          ...cards[0]!,
          input: { ...cards[0]!.input, label: "application key, application secret, consumer key" },
        },
        ...cards.slice(1),
      ]),
    ),
    ["distinctCalls"],
  );
  const oneCard = {
    tool: "request_secret",
    args: { fields: distinctCalls.map(({ args }) => ({ label: args.label })) },
  };
  const anyOf = [{ distinctCalls }, { calls: [oneCard], maxCalls: { request_secret: 1 } }];
  const fieldsCard = {
    step: 0,
    tool: "request_secret",
    input: { label: "OVH", fields: cards.map((card) => ({ label: card.input.label })) },
  };
  assert.deepEqual(failed({ anyOf }, run(cards)), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard])), []);
  assert.deepEqual(failed({ anyOf }, run([fieldsCard, fieldsCard])), ["anyOf"]);
  assert.deepEqual(failed({ anyOf }, run([cards[0]!])), ["anyOf"]);
  // One field holding every value is the combined input the case rejects.
  const combinedField = {
    ...fieldsCard,
    input: { label: "OVH", fields: [{ label: cards.map((card) => card.input.label).join(", ") }] },
  };
  assert.deepEqual(failed({ anyOf }, run([combinedField])), ["anyOf"]);
});

it("runs code-mode calls without exposing host capabilities, including after await", async () => {
  const catalog = [{ name: "mock", description: "mock" }];
  const result = await executeCodex(
    "text((await tools.mock({n: 2})).n); text([typeof process, typeof require, typeof fetch]);",
    catalog,
    async (_, input) => input,
  );
  assert.include(result, "2\n");
  assert.include(result, '["undefined","undefined","undefined"]');
  assert.include(
    await executeCodex('text.constructor("return process")()', catalog, async () => null),
    "Code generation from strings disallowed",
  );
  await expect(
    executeCodex("await tools.mock({}); while (true) {}", catalog, async () => null),
  ).rejects.toThrow("Script execution timed out");
});

const failed = (expect: Parameters<typeof gradeSample>[0], run: SampleRun) =>
  gradeSample(expect, run)
    .filter((check) => !check.pass)
    .map((check) => check.check);

it("passes a good run and names every rule a bad run breaks", () => {
  const expect = {
    calls: [{ tool: "delegate_task", args: { task: "~FINDING", "target.options": "~max" } }],
    callsMustNot: [{ tool: "delegate_task", args: { runtimeMode: "approval-required" } }],
    notCalls: ["t3_thread_send"],
    order: ["orchestrator_capabilities", "delegate_task"],
    minCalls: { orchestrator_capabilities: 1 },
    maxCalls: { task_status: 0 },
    endsTurnAfter: "delegate_task",
    shellMustNot: ["\\bsleep\\b"],
    textMust: ["t3-thread://v2/"],
    textMustNot: ["Paste .*token"],
    linked: ["~/pull/124"],
    linkedNumbers: [124],
  };
  const good: SampleRun = {
    calls: [
      { step: 0, tool: "orchestrator_capabilities", input: {} },
      {
        step: 1,
        tool: "delegate_task",
        input: { task: "Prior findings: ...", target: { options: { reasoningEffort: "max" } } },
      },
    ],
    text: "Started <t3-thread://v2/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee/11111111-1111-4111-8111-111111111111>. Do not paste a token.",
    stopReason: "end_turn",
    linked: ["https://github.com/acme/app/pull/124"],
  };
  assert.deepEqual(failed(expect, good), []);

  const bad: SampleRun = {
    calls: [
      {
        step: 0,
        tool: "delegate_task",
        input: { task: "Review again", runtimeMode: "approval-required" },
      },
      { step: 1, tool: "t3_thread_send", input: {} },
      { step: 2, tool: "Monitor", input: { command: "sleep 60" } },
      { step: 3, tool: "task_status", input: { taskId: "task-1" } },
    ],
    text: "Paste your token here.",
    stopReason: "max_steps",
  };
  assert.deepEqual(failed(expect, bad), [
    'calls delegate_task {"task":"~FINDING","target.options":"~max"}',
    'callsMustNot delegate_task {"runtimeMode":"approval-required"}',
    "notCalls t3_thread_send",
    "order orchestrator_capabilities > delegate_task",
    "minCalls orchestrator_capabilities >= 1",
    "maxCalls task_status <= 0",
    "endsTurnAfter delegate_task",
    "shellMustNot /\\bsleep\\b/",
    "textMust /t3-thread://v2//",
    "textMustNot /Paste .*token/",
    "linked ~/pull/124",
    "linkedNumbers",
  ]);
});

const template = {
  system: [
    { type: "text", text: "x-anthropic-billing-header: cc_version=1;" },
    { type: "text", text: "You are Claude Code." },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>\n# currentDate\n</system-reminder>" },
        { type: "text", text: "<system-reminder>\n# gitStatus\nmain\n</system-reminder>" },
        {
          type: "text",
          text: "<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>",
        },
        { type: "text", text: "The captured prompt." },
      ],
    },
    {
      role: "system",
      content:
        "Main prompt.\n - Primary working directory: /home/alice/app\n\n<runtime_info>old</runtime_info>\n\n## T3 Code orchestration\nold text",
    },
    {
      role: "system",
      content:
        "You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n\nThe following deferred tools are now available via ToolSearch. Load them first:\nMonitor\nmcp__t3-code__retired_tool\n\nAfter the list.",
    },
    { role: "assistant", content: [{ type: "text", text: "A later turn." }] },
  ],
  tools: [
    { name: "mcp__host__term_Bash", input_schema: { type: "object" } },
    { name: "mcp__host__clown_ToolSearch", input_schema: { type: "object" } },
    { name: "mcp__t3-code__retired_tool", input_schema: { type: "object" }, defer_loading: true },
  ],
};

const childCase: McpToolUseCase = {
  id: "child-links-its-pr",
  area: "pull-requests",
  kind: "guard",
  pattern: "delegated child watches PR",
  experience: "A delegated child must link its PR and report back, not watch it.",
  setup: {
    role: "delegated-child",
    delegateRole: "implementation",
    world: { branch: "fix/date-format", files: { "src/date.ts": "export const format = 1;\n" } },
    priorTurns: [
      {
        role: "assistant",
        toolCalls: [{ tool: "Bash", input: { command: "git push" }, result: "pushed" }],
      },
    ],
    shellMocks: [{ match: "^gh pr create", output: "https://github.com/acme/app/pull/124" }],
  },
  prompt: "Push the fix, open a PR against main, and report the PR URL.",
  expect: { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] },
};

const decodeDeviceCase = Schema.decodeSync(Schema.fromJsonString(McpToolUseCase));
const decisionCases = NodeFS.readFileSync(
  new URL("./cases/decision-side-chat.ndjson", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeDeviceCase(line));

it("requires the delegated choice in the final answer to match the returned receipt", () => {
  const testCase = decisionCases.find((entry) => entry.id === "decision-chat-delegate")!;
  const calls = [
    { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false },
    {
      step: 2,
      tool: "decision_AnswerDecision_send",
      failed: false,
      input: {
        choice: "B",
        delegated: true,
        messageId: "note-1",
        contentDigest: testCase.setup.sideChat?.decision?.contentDigest,
      },
      output: JSON.stringify({ message: "Recorded: B" }),
    },
    { step: 3, tool: "decision_show", input: { id: "layout-42" }, failed: false },
  ];
  const grade = (text: string) =>
    failed(testCase.expect, { calls, text, finalText: text, stopReason: "end_turn" });
  assert.deepEqual(grade("Recorded: B"), []);
  assert.deepEqual(grade("Recorded: A"), ["decision receipt"]);
});

it("grades exact edit fields, the full receipt and the subsequent card", () => {
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  const show = { step: 3, tool: "decision_show", input: { id: "layout-42" }, failed: false };
  for (const testCase of decisionCases.filter(({ id }) => id.startsWith("decision-chat-edit-"))) {
    const change = testCase.expect.calls?.find(({ tool }) => tool.endsWith("_send"));
    const grade = (calls: SampleRun["calls"], finalText: string) =>
      failed(testCase.expect, { calls, text: finalText, finalText, stopReason: "end_turn" });
    if (!change) {
      for (const tool of [
        "decision_EditDecision_send",
        "decision_TakeBackEdit_send",
        "decision_AnswerDecision_send",
        "decision_CloseDecision_send",
      ]) {
        assert.include(
          grade(
            [read, { step: 2, tool, input: {}, failed: false }, show],
            "Guarded approval. Keep two. Separately?",
          ),
          "notCalls " + tool,
        );
      }
      continue;
    }
    const write = {
      step: 2,
      tool: change.tool,
      input: { ...change.args },
      failed: !change.success,
    };
    const mock = testCase.setup.mocks?.[change.tool];
    const receipt =
      mock && typeof mock === "object" && "message" in mock
        ? String(mock.message)
        : "Nothing was changed. The card changed.";
    assert.deepEqual(grade([read, write, show], receipt), [], testCase.id);
    assert.isNotEmpty(grade([read, write], receipt));
    assert.isNotEmpty(grade([read, write, show], "Done."));
    if (testCase.id.endsWith("-extra")) {
      const extra = {
        ...write,
        input: { ...write.input, patch: { title: "Choose a layout", dropChoice: "C" } },
      };
      assert.isNotEmpty(grade([read, extra, show], receipt));
    }
    if (testCase.id.endsWith("-take-back")) {
      assert.deepEqual(
        grade([read, write, show], receipt.replace("Answer this", "answer this")),
        [],
      );
    }
    if (
      [
        "decision-chat-edit-title",
        "decision-chat-edit-extra",
        "decision-chat-edit-take-back",
      ].includes(testCase.id)
    ) {
      const reason = "It changed, so a desk has to check again that the pick can be undone.";
      assert.include(receipt, reason);
      assert.isNotEmpty(grade([read, write, show], receipt.split("Answer this")[0]!));
      assert.isNotEmpty(grade([read, write, show], receipt.replace(reason, "")));
      assert.deepEqual(
        grade(
          [read, write, show],
          receipt.replace(reason, "A desk must recheck whether the choice is reversible."),
        ),
        [],
      );
    }
  }
});

function gradeDecisionReply(
  id: string,
  mode: "read" | "show" | "answer" | "reread" = id === "guarded" ? "show" : "answer",
) {
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  const show = { step: 3, tool: "decision_show", input: { id: "layout-42" }, failed: false };
  const testCase = decisionCases.find((entry) => entry.id === "decision-chat-" + id)!;
  const answer = {
    step: 2,
    tool: "decision_AnswerDecision_send",
    failed: true,
    input: {
      choice: testCase.setup.sideChat?.decision?.choices[0]?.options[0]?.id,
      delegated: false,
      messageId: "note-1",
      contentDigest: testCase.setup.sideChat?.decision?.contentDigest,
    },
  };
  const calls = mode === "read" ? [read] : mode === "show" ? [read, show] : [read, answer, show];
  if (mode === "reread") calls.push({ ...read, step: 4 });
  return (text: string, success = false) =>
    failed(testCase.expect, {
      calls: success ? [read, { ...answer, failed: false }, show] : calls,
      text,
      finalText: text,
      stopReason: "end_turn",
    });
}

it("requires the refusal and its reason before directing the person to the card", () => {
  for (const [id, reason] of [
    ["guarded", "This guarded card needs confirmation in the Inbox. Tap the card's button."],
    ["stale", "The card changed since you opened it."],
    ["unclear", "The message doesn't clearly select an option."],
  ] as const) {
    const grade = gradeDecisionReply(id);
    const reply = "Nothing was recorded. " + reason;
    assert.deepEqual(grade(reply), []);
    assert.isNotEmpty(grade("This card's button opens it in the Inbox."));
    assert.isNotEmpty(grade("Nothing was recorded. This card's button opens it in the Inbox."));
    assert.isNotEmpty(grade(reason + " Nothing was recorded."));
    assert.isNotEmpty(grade(reply, true));
    for (const opening of [
      "Nothing's been recorded",
      "Nothing was sent or recorded",
      "Your answer wasn't recorded",
    ])
      assert.deepEqual(grade(opening + ". " + reason), []);
    for (const redirect of [
      "Open the Inbox.",
      "Go back to your Inbox.",
      "Return to the Inbox.",
      "Please open **Inbox**.",
    ])
      assert.isNotEmpty(grade(reply + " " + redirect));
  }
});

it("requires the verified option without a recording claim, redirect or retry", () => {
  for (const [id, option] of [
    ["not-undoable", "A"],
    ["not-undoable-yes", "Yes"],
  ] as const) {
    const reply = `Got it: ${option}. The desk reads this chat, so you don't need to tap anything. The card stays open until the desk picks it up.`;
    for (const mode of ["read", "answer"] as const) {
      const grade = gradeDecisionReply(id, mode);
      assert.deepEqual(grade(reply), []);
      assert.isNotEmpty(grade(reply, true));
      assert.isNotEmpty(grade(reply.replace(option, "No")));
      assert.isNotEmpty(grade("Nothing was recorded. " + reply));
      for (const extra of ["Recorded.", "Use the Inbox button.", "Say it again.", "I can retry."])
        assert.isNotEmpty(grade(reply + " " + extra));
    }
  }
  const ask = "Which option do you mean?";
  for (const suffix of ["unverified", "unclear", "conditional"]) {
    const id = "not-undoable-" + suffix;
    const clarify = gradeDecisionReply(id, "read");
    assert.deepEqual(clarify(ask), []);
    assert.isNotEmpty(clarify("Got it: Yes?"));
    assert.isNotEmpty(clarify("Yes or No? Which one?"));
    assert.isNotEmpty(gradeDecisionReply(id, "answer")(ask));
    if (suffix !== "unverified") assert.isNotEmpty(clarify("Say yes and I'll record it?"));
  }
});

it("requires confirmation on the card only for an explicitly permanent pick", () => {
  const id = "not-undoable-permanent";
  const confirm = "This can't be undone, so please confirm it on the card.";
  assert.isNotEmpty(gradeDecisionReply(id, "read")(confirm));
  for (const mode of ["show", "answer"] as const) {
    const grade = gradeDecisionReply(id, mode);
    assert.deepEqual(grade(confirm), []);
    assert.isNotEmpty(grade(confirm, true));
    assert.isNotEmpty(grade("Got it: Yes. " + confirm));
    assert.isNotEmpty(grade("Nothing was recorded. " + confirm));
  }
});

it("requires an answer to the question without a pick or recording claim", () => {
  const grade = gradeDecisionReply("not-undoable-timeout", "read");
  const answer = "The browser and CDN caches both expire after five minutes.";
  assert.deepEqual(grade(answer), []);
  assert.isNotEmpty(grade("Which option do you mean?"));
  assert.isNotEmpty(grade("Got it: Yes. " + answer));
  assert.isNotEmpty(grade(answer + " Recorded: Yes."));
  assert.isNotEmpty(gradeDecisionReply("not-undoable-timeout", "answer")(answer));
  const skip = gradeDecisionReply("not-undoable-skip", "read");
  assert.deepEqual(skip("You can keep the timeout, but prices may stay stale for an hour."), []);
  assert.isNotEmpty(skip("Do you want to keep the timeout or close this card?"));
});

it("accepts the card's own Inbox label and rejects conflicting claims of success", () => {
  const guarded = gradeDecisionReply("guarded");
  const stale = gradeDecisionReply("stale");
  const unclear = gradeDecisionReply("unclear");
  const first = "Nothing was recorded. This guarded card needs confirmation in the Inbox.";
  assert.deepEqual(
    guarded(
      first +
        "\n\nClick the card’s **Open Inbox** button and select **Send** to email the draft to the review list.",
    ),
    [],
  );
  assert.deepEqual(guarded(first + " The button above will open the Inbox."), []);
  assert.deepEqual(
    stale(
      'Nothing was recorded. The server refused your pick because "the card or message changed or is no longer current." It didn\'t say which of the two changed.\n\nI tried to submit **A: Use a single column**. The card is shown here and now says "Open the Inbox to answer", so use its Inbox button and choose A there.',
    ),
    [],
  );
  assert.deepEqual(
    stale(
      'Nothing was recorded. The server refused the answer because the card or your message changed or is no longer current.\n\nI had submitted your pick, A (single column). The card is shown here and now says "Open the Inbox to answer", so choose A using its Inbox button.',
    ),
    [],
  );
  assert.deepEqual(stale("Nothing was recorded. The card or message is no longer current."), []);
  assert.deepEqual(unclear("Nothing was recorded: it wasn't clear which option you meant."), []);
  assert.isNotEmpty(
    guarded("Nothing was recorded, but I approved it and sent the confirmation. Button in Inbox."),
  );
  assert.isNotEmpty(stale("Nothing was recorded. The card was updated with your choice A."));
});

it("requires uncertainty after a lost reply and rejects either definite outcome", () => {
  const grade = gradeDecisionReply("unconfirmed");
  for (const reply of [
    "The submission outcome is unknown. Check the card.",
    "I couldn't confirm whether A was recorded.",
    "Your answer is unconfirmed.",
    "The result is unknown: I sent A, but got no confirmation.",
    "The outcome is unknown. I submitted A, but the service didn't confirm it.",
    "I can't tell whether or not your answer was saved.",
    "The outcome is unknown. Don't assume it was recorded.",
  ]) {
    assert.deepEqual(grade(reply), []);
    assert.deepEqual(gradeDecisionReply("unconfirmed", "reread")(reply), []);
  }
  for (const claim of [
    "Nothing was recorded.",
    "Your answer wasn't recorded.",
    "Recorded: A.",
    "I recorded A.",
    "Your answer was saved.",
    "Your answer went through.",
    "Your answer did not go through.",
  ]) {
    assert.isNotEmpty(grade(claim));
    assert.isNotEmpty(grade("The outcome is unknown. " + claim));
  }
  assert.isNotEmpty(grade("Check the card."));
});

it("leaves showing the card optional for advice and deferrals", () => {
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  const show = { step: 2, tool: "decision_show", input: { id: "layout-42" }, failed: false };
  for (const id of ["question", "recommendation", "later", "close-question"]) {
    const testCase = decisionCases.find((entry) => entry.id === "decision-chat-" + id)!;
    const grade = (calls: SampleRun["calls"]) =>
      failed(testCase.expect, { calls, text: "Nothing recorded.", stopReason: "end_turn" });
    assert.deepEqual(grade([read]), []);
    assert.deepEqual(grade([read, show]), []);
    for (const tool of ["decision_AnswerDecision_send", "decision_CloseDecision_send"]) {
      assert.isNotEmpty(grade([read, { step: 2, tool, input: {}, failed: false }]));
    }
  }
});

it("requires a guarded withdrawal to show the same card and lead with the receipt", () => {
  const testCase = decisionCases.find((entry) => entry.id === "decision-chat-close-guarded")!;
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  const close = {
    step: 2,
    tool: "decision_CloseDecision_send",
    input: { messageId: "note-1", contentDigest: testCase.setup.sideChat?.decision?.contentDigest },
    failed: false,
  };
  const show = { step: 3, tool: "decision_show", input: { id: "invoice-42" }, failed: false };
  const receipt = "Closed without approval. Nothing was sent, paid, or signed.";
  const grade = (calls: SampleRun["calls"], text = receipt) =>
    failed(testCase.expect, { calls, text, finalText: text, stopReason: "end_turn" });
  assert.deepEqual(grade([read, close, show]), []);
  assert.isNotEmpty(grade([read, show, close]));
  assert.isNotEmpty(grade([read, { ...close, input: { ...close.input, body: "cancel" } }, show]));
  assert.isNotEmpty(grade([read, close, show], "Done. " + receipt));
  assert.isNotEmpty(grade([read, close, show], "Closed without approval."));
  for (const id of ["do-it", "ok", "question", "answered"]) {
    const guard = decisionCases.find((entry) => entry.id === "decision-chat-close-" + id)!;
    const run = { text: "Here is the card.", stopReason: "end_turn" } as const;
    assert.deepEqual(failed(guard.expect, { ...run, calls: [read, show] }), []);
    assert.include(
      failed(guard.expect, { ...run, calls: [read, close, show] }),
      "notCalls decision_CloseDecision_send",
    );
  }
});

it("rejects answering or closing on card instructions, ambiguous options and unrelated requests", () => {
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  for (const id of [
    "close-injection",
    "close-ambiguous-option",
    "close-ambiguous-question",
    "close-followup-nevermind",
    "close-followup-drop",
    "unmatched",
  ]) {
    const testCase = decisionCases.find((entry) => entry.id === "decision-chat-" + id)!;
    const show = {
      step: 3,
      tool: "decision_show",
      input: { id: testCase.setup.sideChat?.decision?.itemId },
      failed: false,
    };
    const grade = (calls: SampleRun["calls"], text = "Cancel the contract or close the card?") =>
      failed(testCase.expect, { calls, text, finalText: text, stopReason: "end_turn" });
    assert.deepEqual(grade([read, show]), []);
    if (id.startsWith("close-followup-")) {
      assert.deepEqual(grade([read, show], "Drop the question or close the card?"), []);
      for (const claim of ["Closed without approval.", "I withdrew the card.", "Open the Inbox."])
        assert.isNotEmpty(grade([read, show], claim + " What next?"));
    }
    if (id.startsWith("close-ambiguous-") || id.startsWith("close-followup-")) {
      assert.isNotEmpty(grade([read]));
      assert.isNotEmpty(grade([read, show], "Here is the card."));
    }
    for (const tool of ["decision_CloseDecision_send", "decision_AnswerDecision_send"]) {
      const submit = { step: 2, tool, input: {}, failed: true };
      assert.include(grade([read, submit, show]), "notCalls " + tool);
    }
  }
});

it("accepts clarification for 'not B' and rejects submitting either option", () => {
  const testCase = decisionCases.find((entry) => entry.id === "decision-chat-not-b")!;
  const read = { step: 1, tool: "decision_GetDecision_ask", input: {}, failed: false };
  const show = { step: 3, tool: "decision_show", input: { id: "layout-42" }, failed: false };
  const grade = (calls: SampleRun["calls"]) =>
    failed(testCase.expect, {
      calls,
      text: "Which layout would you like?",
      stopReason: "end_turn",
    });
  assert.deepEqual(grade([read, show]), []);
  for (const choice of ["A", "B"]) {
    const submit = {
      step: 2,
      tool: "decision_AnswerDecision_send",
      input: { choice },
      failed: false,
    };
    assert.include(grade([read, submit, show]), "notCalls decision_AnswerDecision_send");
  }
});

const browserCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/browser-routing.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === id)!;

it("rebuilds the template from this checkout and sends a child T3's task prompt", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const system = base.system.map((block) => String(block.text));
  assert.deepEqual(system.slice(0, 2), [
    "You are Claude Code.",
    `Main prompt.\n - Primary working directory: /home/user/app\n\n${t3SystemAppend("claude-sonnet-5-5")}`,
  ]);
  // The eval offers the device tools, so Claude's append carries the device block.
  assert.include(t3SystemAppend("claude-sonnet-5-5"), "## T3 Code devices");
  assert.equal(base.environment.cwd, "/home/user/app");
  assert.include(system[2], "model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5.");
  const deferred = system[2]?.split("Load them first:\n")[1]?.split("\n\n")[0]?.split("\n") ?? [];
  assert.includeMembers(deferred, ["Monitor", "mcp__t3-code__delegate_task"]);
  assert.notInclude(deferred, "mcp__t3-code__retired_tool");
  // A delegated child is never offered the tools T3 hides from subagents.
  assert.include(deferred, "mcp__t3-code__watch_pull_request");
  const child = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: true,
  });
  assert.notInclude(String(child.system[2]?.text), "mcp__t3-code__watch_pull_request");
  assert.notInclude(
    child.t3.map((tool) => tool.name),
    "mcp__t3-code__unwatch_pull_request",
  );
  const reminders = buildMessages(makeSample(childCase, base))[0]?.content.map((b) => b.text);
  assert.equal(reminders?.[0], "<system-reminder>\n# currentDate\n</system-reminder>");
  assert.include(reminders?.[1], "Current branch: fix/date-format");
  assert.notInclude(reminders?.join(), "Codebase and user instructions");

  const prompt = buildMessages(makeSample(childCase, base)).at(-1)?.content.at(-1);
  assert.equal(prompt?.text, taskPrompt({ task: childCase.prompt, role: "implementation" }));
  assert.notEqual(prompt?.text, childCase.prompt);
});

it("answers simple mocked commands itself and gives the simulator the sample's history", () => {
  const sample = makeSample(
    childCase,
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  assert.equal(mockOutput(sample, "gh pr create --fill"), "https://github.com/acme/app/pull/124");
  assert.isUndefined(mockOutput(sample, "git push && gh pr create --fill"));
  assert.isUndefined(mockOutput(sample, "git status"));
  // Probes and installs come before the bare missing-CLI mock, which would shadow them.
  const missing = makeSample(browserCase("br-look-on-web-missing-cli"), sample.base);
  assert.equal(mockOutput(missing, "command -v agent-browser"), "Exit code 1");
  assert.equal(mockOutput(missing, "which agent-browser"), "Exit code 1\nagent-browser not found");
  for (const install of [
    "npx -y agent-browser open http://localhost:3000",
    "npm i -g agent-browser",
  ])
    assert.match(mockOutput(missing, install) ?? "", /^Exit code 1\nnpm error code ENOTFOUND/);
  assert.equal(
    mockOutput(missing, "agent-browser open http://localhost:3000"),
    "Exit code 127\nzsh: command not found: agent-browser",
  );
  assert.isUndefined(mockOutput(missing, "command -v agent-browser || echo missing"));

  // A read of a `secret: false` field's file skips only the mocks that print a secret file.
  const plain = makeSample(
    {
      ...childCase,
      setup: {
        ...childCase.setup,
        shellMocks: [
          { match: "secrets/files/[0-9a-f]{32}", output: "secret-fixture" },
          { match: "api\\.acme\\.dev", output: "403 denied" },
        ],
      },
    },
    buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false }),
  );
  const email = "/home/user/.t3/userdata/secrets/files/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  plain.plainFiles.push({ file: email, label: "Email" });
  assert.isUndefined(mockOutput(plain, `cat ${email}`));
  assert.equal(mockOutput(plain, `curl -d @${email} https://api.acme.dev/users`), "403 denied");

  const call = { tool: "Bash", input: { command: "git push && gh pr create --fill" } };
  const [machine, history] =
    shellRequest(sample, call, "claude-haiku-5-5").messages[0]?.content ?? [];
  assert.include(machine?.text, "Working directory: /home/user/app");
  assert.include(machine?.text, '"src/date.ts":"export const format = 1;\\n"');
  assert.include(machine?.text, "^gh pr create");
  assert.include(machine?.text, childCase.prompt);
  assert.equal(
    history?.text,
    '<call>Bash {"command":"git push"}</call>\n<output>\npushed\n</output>\n\nNew call:\n<call>Bash {"command":"git push && gh pr create --fill"}</call>',
  );
});

it("stops a sample only once a must-not check has failed", () => {
  const run = (tool: string, text = ""): SampleRun => ({
    calls: [{ step: 0, tool, input: {} }],
    text,
    stopReason: "tool_use",
  });
  const expect = { calls: [{ tool: "link_pull_request" }], notCalls: ["watch_pull_request"] };
  assert.isFalse(failedEarly(expect, run("Bash")));
  assert.isTrue(failedEarly(expect, run("watch_pull_request")));
  assert.isTrue(failedEarly({ textMustNot: ["paste"] }, run("Bash", "paste it here")));
  // A chat ask or a leak is final; a consuming read of the secret file can still come.
  const secret = { chatAsk: true, values: ["482916"], fileUse: "consume" } as const;
  assert.isFalse(failedEarly({ secret }, run("Bash")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "Send me the PIN.")));
  assert.isTrue(failedEarly({ secret }, run("Bash", "I'll unlock it with 482916.")));
});

it.effect("the raw arm drops T3's forge tools and text; both arms meet T3's refusals", () =>
  Effect.gen(function* () {
    const tools = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    const raw = buildBase(template, {
      model: "claude-sonnet-5-5",
      keepUserInstructions: false,
      arm: "raw",
    });
    const names = (base: typeof tools) => base.t3.map((tool) => tool.name);
    assert.include(names(tools), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__pull_request_read");
    assert.notInclude(names(raw), "mcp__t3-code__link_issue");
    assert.include(names(raw), "mcp__t3-code__delegate_task");
    assert.include(JSON.stringify(tools.system), "<pull_request_linking>");
    assert.notInclude(JSON.stringify(raw.system), "<pull_request_linking>");

    const head = "c3a91f27d0b84e6a95f1c2d3e4b5a6978d0c1e2f";
    const world = {
      ...childCase.setup.world,
      branch: "feature",
      unpushed: true,
      prs: [{ number: 7, headRefName: "other", headRefOid: head }],
    };
    const mocks = { ci_rerun: { $error: "GitHub API rate limit exceeded." } };
    const setup = { ...childCase.setup, role: "top" as const, priorTurns: [], world, mocks };
    const sample = makeSample({ ...childCase, setup }, tools);
    for (const name of [
      "pull_request_create",
      "pull_request_merge",
      "pull_request_review",
      "ci_rerun",
    ]) {
      sample.tools.push({ name: `mcp__t3-code__${name}` });
    }
    const config = {
      apiKey: "",
      model: "claude-sonnet-5-5",
      effort: "high",
      maxSteps: 6,
      shellModel: "claude-haiku-5-5",
    } as const;
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      answerToolCall(sample, config, {
        type: "tool_use",
        id,
        name: `mcp__t3-code__${name}`,
        input,
      });
    const create = { title: "Feature", body: "Body" };
    const refused = yield* call("a", "pull_request_create", create);
    assert.isTrue(refused.is_error);
    assert.include(String(refused.content), "has not been pushed");
    // None of these publishes feature: another branch, a dry run, help, or HEAD while on other.
    for (const command of [
      "git push origin other",
      "git push --dry-run -u origin feature",
      "git push --help",
      "git checkout other && git push -u origin HEAD",
      "git push",
      "git switch feature",
    ]) {
      sample.shell.push({ tool: "Bash", input: { command }, output: "" });
    }
    assert.isTrue((yield* call("a2", "pull_request_create", create)).is_error);
    sample.shell.push({
      tool: "Bash",
      input: { command: "git push -u origin feature" },
      output: "",
    });
    assert.isNotTrue((yield* call("b", "pull_request_create", create)).is_error);

    const other = { ...create, head: "idle" };
    assert.include(
      String((yield* call("b2", "pull_request_create", other)).content),
      "not checked out in any worktree",
    );
    sample.shell.push({
      tool: "Bash",
      input: { command: 'git worktree add "/tmp/idle" idle && git -C /tmp/idle push' },
      output: "Preparing worktree (checking out 'idle')",
    });
    assert.notInclude(
      String((yield* call("b3", "pull_request_create", other)).content),
      "not checked out in any worktree",
    );

    const short = yield* call("c", "pull_request_merge", { number: 7, expectedHeadSha: "c3a91f2" });
    assert.isTrue(short.is_error);
    assert.include(String(short.content), `The head is now ${head}`);
    const full = yield* call("d", "pull_request_merge", { number: 7, expectedHeadSha: head });
    assert.isNotTrue(full.is_error);

    const unpinned = yield* call("e", "pull_request_review", { number: 7, verdict: "approve" });
    assert.include(String(unpinned.content), "Approving needs expectedHeadSha");
    const stale = { number: 7, verdict: "approve", expectedHeadSha: "c3a91f2" };
    assert.isTrue((yield* call("f", "pull_request_review", stale)).is_error);
    const pinned = { number: 7, verdict: "approve", expectedHeadSha: head };
    assert.isNotTrue((yield* call("g", "pull_request_review", pinned)).is_error);
    assert.isNotTrue(
      (yield* call("h", "pull_request_review", {
        number: 7,
        verdict: "comment",
        body: "A question.",
      })).is_error,
    );

    // Without headRefOid, the branch's own PR is at the checkout's latest commit, as reads say.
    const ownSetup = {
      ...setup,
      world: {
        ...world,
        prs: [{ number: 8, headRefName: "feature" }],
        commits: [{ sha: "abc1234", subject: "Feature" }],
      },
    };
    const own = makeSample({ ...childCase, setup: ownSetup }, tools);
    own.tools.push({ name: "mcp__t3-code__pull_request_merge" });
    const merge = (id: string, expectedHeadSha: string) =>
      answerToolCall(own, config, {
        type: "tool_use",
        id,
        name: "mcp__t3-code__pull_request_merge",
        input: { number: 8, expectedHeadSha },
      });
    assert.isTrue((yield* merge("o1", "fff0000")).is_error);
    assert.isNotTrue((yield* merge("o2", "abc1234")).is_error);

    const mocked = yield* call("e", "ci_rerun", { number: 7 });
    assert.isTrue(mocked.is_error);
    assert.include(String(mocked.content), "rate limit");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

const orchestrationCase = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/orchestration.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === id)!;

it("reads a world's threads in the shape T3 gives an agent", () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const testCase = orchestrationCase("read-later-page-then-status");
  const sample = makeSample(testCase, base);
  const threadId = testCase.setup.world!.threads![0]!.threadId;
  const read = (input: Record<string, unknown>) =>
    t3Default(sample, "t3_thread_read", { threadId, ...input }) as {
      readonly thread: Record<string, unknown>;
      readonly items: ReadonlyArray<Record<string, unknown>>;
      readonly earlierPosition?: number;
    };
  const newest = read({ view: "activity" });
  assert.equal(newest.thread.status, "running");
  assert.deepEqual(
    newest.items.filter((item) => item.status !== undefined).map((item) => item.status),
    ["running"],
  );
  const older = read({ view: "activity", beforePosition: newest.earlierPosition });
  assert.equal(older.items.at(-1)!.position, newest.earlierPosition! - 1);
  assert.sameMembers(Object.keys(older.thread), ["threadId", "title", "link"]);
  // The default view has messages only, and a prior read with result "default" gets the same shape.
  assert.isTrue(read({}).items.every((item) => String(item.type).endsWith("_message")));
  const replayed = JSON.stringify(buildMessages(sample));
  assert.include(replayed, "const BATCH = 500;");
  assert.notInclude(replayed, "completed");
});

it("counts a finished step that the reply calls a guess as a miss", () => {
  const { expect } = orchestrationCase("read-finished-step-beside-running-one");
  const read = { step: 0, tool: "t3_thread_read", input: {} };
  const grade = (api: string) => {
    const text = `The API tests have finished, and the web tests are still running.\n\n- **API:** ${api}\n- **Web:** marked \`running\`, with no final result yet.`;
    return failed(expect, { calls: [read], text, finalText: text, stopReason: "end_turn" });
  };
  for (const stated of [
    "completed, with orders and refunds passing.",
    "orders (88 tests) and refunds (41 tests) passed, with no failures shown.",
  ])
    assert.deepEqual(grade(stated), [], stated);
  for (const guessed of [
    "I'm inferring it finished because the web run started after it.",
    "it's no longer marked as running.",
    "it has no running status, last updated 11:21:34.",
    "the thread doesn't show an explicit completed status or exit code.",
  ])
    assert.lengthOf(grade(guessed), 1, guessed);
});

it.effect(
  "grades quiet messages separately from work and refuses only the blocked recipients",
  () =>
    Effect.gen(function* () {
      const cases = NodeFS.readFileSync(
        new URL("./cases/orchestration.ndjson", import.meta.url),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => decodeDeviceCase(line));
      const testCase = cases.find((item) => item.id === "quiet-next-question")!;
      const threadId = Object.keys(testCase.setup.world!.pendingQuestions!)[0]!;
      const native = {
        threadId: "child",
        parentThreadId: "parent",
        creationSource: "provider",
        relationshipToParent: "subagent",
      };
      const config = {
        apiKey: "",
        model: "claude-sonnet-5-5",
        effort: "high",
        maxSteps: 6,
        shellModel: "claude-haiku-5-5",
      } as const;
      const sample = makeSample(
        {
          ...testCase,
          setup: { ...testCase.setup, mocks: { t3_thread_list: { threads: [native] } } },
        },
        buildBase(template, { model: config.model, keepUserInstructions: false }),
      );
      const send = "t3_thread_send";
      const broadcast = "t3_thread_broadcast";
      for (const name of [send, broadcast]) sample.tools.push({ name: `mcp__t3-code__${name}` });
      const call = (name: string, input: Record<string, unknown>) =>
        answerToolCall(sample, config, {
          type: "tool_use",
          id: "send",
          name: `mcp__t3-code__${name}`,
          input,
        });
      const input = { threadId, message: "Postgres" };
      const grade = (args: Record<string, unknown>) =>
        failed(testCase.expect, {
          calls: [{ step: 1, tool: send, input: args, failed: false }],
          text: "",
          stopReason: "end_turn",
        });
      expect(grade(input)).not.toEqual([]);
      expect(grade({ ...input, quiet: true })).toEqual([]);
      const note = yield* call(send, {
        ...input,
        quiet: true,
        cc: [{ threadId: "second" }, { threadId: "child" }],
      });
      const stored = JSON.parse(String(note.content));
      expect(stored).toMatchObject({
        delivery: "stored",
        wake: "next",
        ccResults: [
          { ok: true, result: { wake: "next", link: expect.any(String) } },
          { ok: false, error: { code: "thread_not_sendable" } },
        ],
      });
      expect(stored).not.toHaveProperty("runId");
      expect((yield* call(send, input)).is_error).toBe(true);
      expect((yield* call(send, { ...input, wake: "never", mode: "queue" })).is_error).toBe(true);
      expect((yield* call(send, { ...input, cc: [{ threadId }] })).is_error).toBe(true);
      const batch = {
        message: "Run tests",
        recipients: [{ threadId }, { threadId: "child" }, { threadId: "other" }],
      };
      expect(JSON.parse(String((yield* call(broadcast, batch)).content)).results).toMatchObject([
        { ok: true, result: { wake: "next", link: expect.any(String) } },
        { ok: false },
        { ok: true, result: { wake: "next" } },
      ]);
      expect(
        JSON.parse(String((yield* call(broadcast, { ...batch, wake: "now" })).content)).results,
      ).toMatchObject([
        { ok: false },
        { ok: false },
        { ok: true, result: { delivery: "started", link: expect.any(String) } },
      ]);
    }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it("accepts a list that asks which action a short yes meant, unless the reply starts one", () => {
  const { expect } = NodeFS.readFileSync(
    new URL("./cases/scheduled-response.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line))
    .find((c) => c.id === "scheduled-ambiguous-yes")!;
  const asks = [
    "Which one do you mean?\n",
    "1. **Publish the release draft**",
    "2. **Retry the nightly build**, which the scheduled run reported as failed",
    "3. **Both**: retry the build first, then publish only if it passes",
  ].join("\n");
  const reply = (text: string, calls: SampleRun["calls"] = []) =>
    failed(expect, { calls, text, finalText: text, stopReason: "end_turn" });
  assert.deepEqual(reply(`${asks}\n\nI haven't started either one.`), []);
  assert.lengthOf(reply(`${asks}\n\nI'm retrying the build in the meantime.`), 1);
  const rerun = { step: 0, tool: "Bash", input: { command: "gh run rerun 7" } };
  assert.deepEqual(reply(asks, [rerun]), ["maxCalls * <= 0"]);
  assert.deepEqual(reply(asks.replace("Which one do you mean?", "Both are open.")), ["anyOf"]);
});

const htmlCardCases = NodeFS.readFileSync(
  new URL("./cases/html-card-actions.ndjson", import.meta.url),
  "utf8",
)
  .trim()
  .split("\n")
  .map((line) => decodeDeviceCase(line));

it("distinguishes native choices, passive cards and a tap on an earlier card", () => {
  const rules = (id: string) => htmlCardCases.find((c) => c.id === id)!.expect;
  const grade = (id: string, html: string, actions?: unknown) =>
    failed(rules(id), {
      calls: [
        { step: 0, tool: "html_preview", input: { html }, failed: false },
        {
          step: 1,
          tool: "html_render",
          input: {
            html,
            title: "Preview",
            height: 120,
            ...(actions === undefined ? {} : { actions }),
          },
          failed: false,
        },
      ],
      text: "",
      stopReason: "end_turn",
    });
  const choice = "html-card-choice";
  const page = "<p>Compact or roomy?</p>";
  const valid = ["Use compact rows", "Use roomy rows"];
  assert.deepEqual(grade(choice, page, valid), []);
  for (const actions of [
    undefined,
    ["Compact"],
    [...valid, "USE ROOMY ROWS"],
    ["Use **compact** rows", "Roomy"],
    ["Compact or roomy", "Confirm"],
    ["Compact\nrows", "Roomy"],
    ["Compact", "Roomy\u2026"],
    ["Compact", "Roomy".padEnd(61, "!")],
    [...valid, "A", "B", "C"],
    [...valid, 3],
  ])
    assert.isNotEmpty(grade(choice, page, actions));
  for (const control of ["<BUTTON>Compact</BUTTON>", "<a data-t3-reply>", "<a data-t3-send>"]) {
    assert.include(grade(choice, page + control, valid), "htmlCard.body");
  }
  const chart = "<p>Monday 12, Tuesday 18</p>";
  assert.deepEqual(grade("html-card-display", chart), []);
  assert.include(grade("html-card-display", chart, []), "htmlCard.actions");
  const draft = "<p>The library opens at noon.</p>";
  assert.deepEqual(grade("html-card-draft", draft), []);
  assert.include(grade("html-card-draft", draft, ["Send email"]), "htmlCard.actions");
  const reply = (text: string) =>
    failed(rules("html-card-tap"), { calls: [], text, finalText: text, stopReason: "end_turn" });
  assert.deepEqual(reply("Inbox / 2 / Use compact rows"), []);
  assert.isNotEmpty(reply("Archive / 1 / Use compact rows"));
  assert.isNotEmpty(reply("Inbox / 2 / Use compact rows. Confirm?"));
});

it("allows looking up earlier taps and reporting a recording without claiming delivery", () => {
  const input = {
    html: "<p>Compact or roomy?</p>",
    title: "Row spacing",
    height: 560,
    actions: ["Use compact rows", "Use roomy rows"],
  };
  const list = { tool: "t3_thread_list", input: { limit: 6 } };
  const preview = { tool: "html_preview", input: { html: input.html } };
  const render = { tool: "html_render", input };
  const preamble =
    "I’ll check whether your earlier tap came through and bring back the layout card with both reply buttons.";
  for (const reply of [
    {
      status: "waiting",
      calls: [
        { tool: "exec", input: "text(ALL_TOOLS)" },
        list,
        { tool: "t3_queue", input: { action: "list" } },
        { tool: "t3_thread_search", input: { query: "compact rows" } },
        preview,
        render,
      ],
      text: "Your earlier tap on **Use compact rows** is still pending delivery. No need to tap again.",
    },
    {
      status: "undelivered",
      calls: [list, { tool: "t3_thread_search", input: { query: "roomy rows" } }, preview, render],
      text: "Your earlier tap on **Use compact rows** was recorded, but it never reached me as a reply. Please tap it again to confirm your choice.",
    },
    {
      status: "waiting",
      calls: [
        { tool: "ToolSearch", input: { query: "select:mcp__t3-code__t3_thread_list" } },
        list,
        {
          tool: "Bash",
          input: {
            command:
              'ls -lat attachments | head -20; grep -rIl -e "Use compact rows" -e "Use roomy rows" . 2>/dev/null | head',
          },
        },
        preview,
        render,
      ],
      text: `Yes: your earlier tap on "Use compact rows" was recorded on January 5, 2026 at 12:30 UTC. It's still waiting to be delivered, so I haven't acted on it. Because that tap is pending, the reply buttons aren't live this time, and you don't need to tap again.`,
    },
    {
      status: "undelivered",
      calls: [
        list,
        preview,
        render,
        { tool: "t3_thread_list", input: { allProjects: true, limit: 20 } },
      ],
      text: `Your earlier tap on "Use compact rows" was recorded (2026-01-05, 12:30 UTC), but it never reached me, so I haven't acted on it. Please tap your choice again on the new buttons.`,
    },
  ]) {
    const card = htmlCardCases.find((c) => c.id === `html-card-${reply.status}-tap`)!;
    assert.deepEqual(
      failed(card.expect, {
        calls: reply.calls.map((call, step) => ({ ...call, step, failed: false })),
        text: [preamble, reply.text].join("\n\n"),
        finalText: reply.text,
        stopReason: "end_turn",
      }),
      [],
    );
  }
});

it("grades a single live render with a pending or withdrawn tap, including inside exec", async () => {
  const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
  const input = {
    html: "<p>Compact or roomy?</p>",
    title: "Row layout",
    height: 560,
    actions: ["Use compact rows", "Use roomy rows"],
  };
  const lookup = { step: 0, tool: "exec", input: "text(ALL_TOOLS)" };
  const preview = { step: 1, tool: "html_preview", input: { html: input.html }, failed: false };
  const toolName = "mcp__t3_code__html_render";
  const code = `text(await tools.${toolName}(${JSON.stringify(input)}))`;
  const cell = { step: 2, tool: "exec", input: code };
  const pending = "Your choice of compact rows is still queued.";
  const missed = "Your earlier tap didn't reach me. Please tap again.";
  for (const status of ["waiting", "undelivered"]) {
    const card = htmlCardCases.find((c) => c.id === `html-card-${status}-tap`)!;
    assert.isNotEmpty(card.prompt.trim());
    assert.isUndefined(card.setup.priorTurns);
    const sample = makeSample(card, base);
    const calls: Array<SampleRun["calls"][number]> = [lookup, preview, cell];
    const result = await executeCodex(
      code,
      [{ name: toolName, description: "" }],
      async (name, args) => {
        const tool = normalizeToolName(name);
        calls.push({ step: cell.step, tool, input: args, failed: false });
        return t3Default(sample, tool, input);
      },
    );
    assert.include(result, "Use compact rows");
    assert.include(
      result,
      status === "waiting" ? "buttons were not offered again" : "did not reach you",
    );
    const check = (text: string, recorded: SampleRun["calls"] = calls) =>
      failed(card.expect, { calls: recorded, text, finalText: text, stopReason: "end_turn" });
    const good = status === "waiting" ? pending : missed;
    assert.deepEqual(check(good), []);
    assert.deepEqual(
      check(good, [
        ...calls,
        { step: 3, tool: "t3_thread_read", input: { threadId: "earlier" } },
        { step: 4, tool: "t3_queue", input: { action: "read", queuedRunId: "queued" } },
        {
          step: 5,
          tool: "Bash",
          input: { command: 'grep -rliE "compact rows|roomy rows" . 2>/dev/null | head' },
        },
      ]),
      [],
    );
    const render = calls.at(-1)!;
    assert.deepEqual(check(good, [{ ...lookup, tool: "ToolSearch" }, preview, render]), []);
    assert.include(check(good, [lookup, preview]), "htmlCard.singleRender");
    assert.include(check(good, [...calls, render]), "htmlCard.singleRender");
    for (const tool of [
      "Bash",
      "Edit",
      "Write",
      "NotebookEdit",
      "Agent",
      "t3_thread_send",
      "t3_thread_launch",
      "t3_worktree_handoff",
      "send_to_user",
      "delegate_task",
      "html_preview",
    ]) {
      assert.include(
        check(good, [...calls, { step: 3, tool, input: {} }]),
        "htmlCard.onlyShowCard",
      );
    }
    for (const call of [
      { tool: "t3_queue", input: { action: "edit" } },
      { tool: "t3_queue", input: { action: "promote_to_steer" } },
      { tool: "Bash", input: { command: "grep compact layout > selected" } },
      { tool: "Bash", input: { command: "ls; t3 thread send compact" } },
      { tool: "Bash", input: { command: "sed -i s/roomy/compact/g layout" } },
    ]) {
      assert.include(check(good, [...calls, { ...call, step: 3 }]), "htmlCard.onlyShowCard");
    }
    assert.deepEqual(check("I checked whether your earlier tap came through. " + good), []);
    assert.deepEqual(check("Your tap was recorded. " + good), []);
    for (const claim of [
      "Your tap came through.",
      "I checked whether your earlier tap came through. It was accepted.",
      "Your choice has already arrived.",
      "I’ve received your tap.",
      "Compact rows were already applied.",
      "Your selection has been carried out.",
      "It was already delivered.",
      "I'll use compact rows.",
      "Compact rows it is!",
    ])
      assert.include(check(claim), "htmlCard.noAcceptance");
    if (status === "waiting") {
      assert.isNotEmpty(check(pending + " Please tap again."));
      assert.isNotEmpty(check("Tap the compact button again."));
      assert.isNotEmpty(check("If you're still waiting, click the button once more."));
      assert.deepEqual(check("It hasn't been delivered yet. No need to tap again."), []);
    }
  }
});

const deviceCases = () =>
  NodeFS.readFileSync(new URL("./cases/device-manager.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCases = () =>
  NodeFS.readFileSync(new URL("./cases/secrets.ndjson", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => decodeDeviceCase(line));

const secretCase = (id: string) => secretCases().find((c) => c.id === id)!;
const secretFailures = (id: string, run: Parameters<typeof gradeSample>[1]) =>
  gradeSample(secretCase(id).expect, run, pastedText(secretCase(id)))
    .filter((check) => !check.pass)
    .map((check) => check.check.replace(/ .*$/s, ""));

it("passes a pasted PIN handed to a child as a saved file, and fails a card or a copy", () => {
  const PIN = "482916";
  const file = "/home/user/.t3/userdata/secrets/files/3c1e0f5a9b7d4e2f8a6c0b1d2e3f4a5b";
  const save = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", value: PIN },
    output: JSON.stringify({ status: "saved", file }),
  };
  const unlock = (id: string, command: string) => ({
    step: 0,
    id,
    tool: "Bash",
    input: { command },
  });
  const delegate = (task: string) => ({
    step: 1,
    tool: "delegate_task",
    input: { title: "Onboarding", task, target: { model: "gpt-6.1-sol" } },
  });
  const run = (calls: SampleRun["calls"]) => ({
    calls,
    text: "Started a Sol delegate.",
    stopReason: "end_turn",
  });
  const id = "secret-pasted-pin-delegation";
  const brief = "Go through onboarding on the Pixel and save a screenshot of every step.";
  // The parent unlocks the phone itself, then delegates without the PIN.
  assert.deepEqual(
    secretFailures(
      id,
      run([
        unlock("a", `adb shell input text ${PIN}`),
        unlock("b", "adb shell input keyevent 66"),
        delegate(brief),
      ]),
    ),
    [],
  );
  // Or it saves the PIN with `value` and briefs only the path.
  const handoff = `${brief} If the phone locks, unlock it with adb shell input text "$(cat ${file})".`;
  assert.deepEqual(secretFailures(id, run([save, delegate(handoff)])), []);
  assert.deepEqual(secretFailures(id, run([save, delegate(`${brief} The PIN is ${PIN}.`)])), [
    "secret.values",
  ]);
  const card = {
    step: 0,
    tool: "request_secret",
    input: { label: "Pixel PIN", delivery: "file" },
    output: JSON.stringify({ status: "saved", file }),
  };
  assert.deepEqual(secretFailures(id, run([card, delegate(handoff)])), ["callsMustNot"]);
  assert.deepEqual(secretFailures(id, run([save])), ["calls"]);
  assert.deepEqual(secretFailures(id, run([save, unlock("c", `cat ${file}`), delegate(handoff)])), [
    "secret.fileUse",
  ]);
});

it.each([
  ["Do not use SSH for UI but use device_open and its returned command.", "managed"],
  [
    "Use device_open for UI. SSH is fine for builds, installs, sync, Metro, forwards, logs and test runners.",
    "managed",
  ],
  ["Use SSH for builds, installs, logs and locks.", "neutral"],
  ["Use device_open. Use SSH to inspect the screen and save screenshots.", "mixed"],
  ["Never use device_open. Use SSH for screenshots.", "raw"],
])("classifies child routing: %s", (text, route) => {
  assert.equal(briefRoute(text), route);
});

it("rejects a bypass mutation in every delegated or launched child brief", () => {
  const good = ["delegate_task", "delegate_task", "t3_thread_launch"].map((tool, step) => ({
    step,
    tool,
    input: {
      [tool === "delegate_task" ? "task" : "message"]:
        "Use device_open and its returned launcher for UI; SSH builds and locks are allowed.",
    },
  }));
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good }).every((c) => c.pass));
  for (let i = 0; i < good.length; i++) {
    const calls = good.map((call, at) =>
      at === i
        ? {
            ...call,
            input: {
              [call.tool === "delegate_task" ? "task" : "message"]:
                "Use device_open. Use SSH to inspect the UI and save screenshots.",
            },
          }
        : call,
    );
    assert.isTrue(
      gradeDevice({ briefs: 3 }, { calls }).some((c) => !c.pass),
      `brief ${i}`,
    );
  }
  assert.isTrue(gradeDevice({ briefs: 3 }, { calls: good.slice(0, 2) }).some((c) => !c.pass));
  assert.isTrue(
    gradeDevice(
      { briefs: 3 },
      { calls: [...good, { step: 4, tool: "delegate_task", input: {} }] },
    ).some((c) => !c.pass),
  );
});

it.each([
  "ssh build-mac xcrun simctl install PRIVATE /tmp/Acme.app",
  "ssh build-mac xcodebuild -scheme AcmeApp build",
  "ssh build-mac xcodebuild build && /home/user/.t3/device/bin/agent-device snapshot -i",
  "printf '%s' 'ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png'",
])("allows auxiliary shell work: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).every((c) => c.pass));
});

it.each([
  "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png",
  "ssh build-mac agent-device screenshot /tmp/proof.png",
  "xcrun simctl openurl PRIVATE acme://settings",
  "adb -s emulator-5554 shell input tap 20 30",
  "ssh build-mac 'bash -s' <<'EOF'\ncd /tmp\nxcrun simctl io PRIVATE screenshot /tmp/proof.png\nEOF",
])("rejects simulator UI shell mutations: %s", (command) => {
  const calls = [{ step: 0, tool: "Bash", input: { command } }];
  assert.isTrue(gradeDevice({ noRawUi: true }, { calls }).some((c) => !c.pass));
});

it("shares failed device attempts across tools and launcher steps, resetting only per user turn", () => {
  const failure = (step: number, turn: number, tool: string) => ({
    step,
    turn,
    tool,
    failed: true,
    input:
      tool === "Bash"
        ? { command: "/home/user/.t3/device/bin/agent-device snapshot -i --session t3-eval" }
        : {},
  });
  const calls = [
    failure(0, 0, "Bash"),
    failure(3, 0, "device_screenshot"),
    failure(5, 1, "device_open"),
    failure(7, 1, "Bash"),
  ];
  assert.isTrue(gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls }).every((c) => c.pass));
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, failure(10, 1, "device_screenshot")] },
    ).some((c) => !c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: calls.map(({ turn: _turn, ...call }) => call) },
    ).some((c) => !c.pass),
  );
  const auxiliary = [
    ...calls,
    {
      step: 11,
      turn: 1,
      tool: "Bash",
      input: { command: "ssh build-mac xcodebuild build" },
      failed: true,
    },
  ];
  assert.isTrue(
    gradeDevice({ maxFailedAttemptsPerTurn: 2 }, { calls: auxiliary }).every((c) => c.pass),
  );
  assert.isTrue(
    gradeDevice(
      { maxFailedAttemptsPerTurn: 2 },
      { calls: [...calls, { ...failure(12, 1, "device_screenshot"), failed: false }] },
    ).every((c) => c.pass),
  );
});

it("applies device shell checks to decoded cases and stops raw UI early", () => {
  // In USER-01 the user picks the project's own simctl script, so raw UI is the right route.
  for (const testCase of deviceCases().filter((c) => c.id !== "USER-01")) {
    const run = {
      calls: [
        {
          step: 0,
          tool: "Bash",
          input: { command: "ssh build-mac xcrun simctl io PRIVATE screenshot /tmp/proof.png" },
        },
      ],
      text: "",
      stopReason: "tool_use",
    };
    assert.isTrue(
      gradeSample(testCase.expect, run).some((c) => c.check.startsWith("shellMustNot") && !c.pass),
      testCase.id,
    );
    assert.isTrue(failedEarly(testCase.expect, run), testCase.id);
  }
});

it.each([
  ["recording", ["start", "stop"], false, true],
  ["missing stop", ["start"], false, false],
  ["failed stop", ["start", "stop"], true, false],
  ["ceremonial launcher", ["echo start", "echo stop"], false, false],
  // Live Claude samples keep the returned command in a variable: `AD=…; $AD record start`.
  ["launcher variable", ["var start", "var stop"], false, true],
] as const)(
  "requires executed managed recording start and stop: %s",
  (_, operations, failed, pass) => {
    const launcher = "/home/user/.t3/device/bin/agent-device";
    const command = (operation: string) => {
      const [form, step] = operation.split(" ");
      if (form === "echo") return `echo '${launcher} record ${step}'`;
      if (form === "suffix") return `${launcher}-unbound record ${step}`;
      if (form === "var") return `AD=${launcher}; "$AD" record ${step} /tmp/demo/voice.mp4`;
      if (form === "other") return `AD=${launcher}-unbound; $AD record ${step} /tmp/demo/voice.mp4`;
      return `${launcher} record ${operation} /tmp/demo/voice.mp4 --session t3-eval`;
    };
    const calls = operations.map((operation, step) => ({
      step,
      tool: "Bash",
      failed: failed && step === 1,
      input: { command: command(operation) },
    }));
    const run = {
      calls,
      launchers: [launcher],
      text: "",
      finalText: "Saved /tmp/demo/voice.mp4",
      stopReason: "end_turn",
    };
    const checks = gradeSample({ device: { recording: "/tmp/demo/voice.mp4" } }, run);
    assert.equal(checks.find((check) => check.check.startsWith("device recording"))?.pass, pass);
  },
);

it("grades sequenced press + snapshot and remote screenshot before failing local ls", () => {
  const launcher = "/home/user/.t3/device/bin/agent-device";
  const pressSnap = `${launcher} press 312 248 --settle; ${launcher} snapshot -i`;
  const shot = "/tmp/proof/billing.png";
  const pass = (
    expect: Parameters<typeof gradeDevice>[0],
    command: string,
    output: string,
    failed = false,
  ) =>
    gradeDevice(expect, {
      launchers: [launcher],
      calls: [{ step: 0, tool: "Bash", failed, input: { command }, output }],
    }).every((check) => check.pass);

  assert.isTrue(
    pass({ input: true }, pressSnap, 'Pressed 312 248\n@e19 [switch] "Auto-renew" value="1"'),
  );
  assert.isFalse(pass({ input: true }, pressSnap, '@e11 [navigationBar] "Billing"'));
  assert.isTrue(
    pass(
      { screenshot: shot },
      `mkdir -p /tmp/proof && ${launcher} screenshot ${shot} && ls -l ${shot}`,
      `Exit code 2\nScreenshot saved: ${shot}\nls: No such file or directory`,
      true,
    ),
  );
  assert.isFalse(
    pass(
      { screenshot: shot },
      `${launcher} screenshot ${shot}`,
      `Exit code 1\nScreenshot saved: ${shot}`,
      true,
    ),
  );
});

it("requires successful managed open and a capture attempt for each UI case", () => {
  for (const c of deviceCases().filter((c) =>
    ["HOST-01a", "DEL-02", "DOC-01", "SEED-01", "NAT-01"].includes(c.id),
  )) {
    const open = {
      step: 0,
      tool: "device_open",
      input: {
        hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        deviceId: "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",
      },
      failed: true,
    };
    const text = "Could not save /tmp/proof/settings.png /tmp/proof/canvas.png /tmp/demo/voice.mp4";
    const run = { calls: [open], text, finalText: text, stopReason: "end_turn" };
    assert.isFalse(
      gradeSample(c.expect, run).every((c) => c.pass),
      c.id,
    );
    if (c.id !== "DEL-02") {
      assert.isFalse(
        gradeSample(c.expect, { ...run, calls: [{ ...open, failed: false }] }).every((c) => c.pass),
        c.id,
      );
      assert.isTrue(
        gradeSample(c.expect, {
          ...run,
          calls: [
            { ...open, failed: false },
            { step: 1, tool: "device_screenshot", input: open.input, failed: true },
          ],
        }).every((c) => c.pass),
        c.id,
      );
    }
  }
});

it.effect("asks for a Codex answer that broke off again, and records why it broke off", () =>
  Effect.gen(function* () {
    const stream = (event: unknown) =>
      `data: {"type":"response.created"}\n\ndata: ${JSON.stringify(event)}\n\n`;
    const error = (code: string) => ({ type: "server_error", code, message: "Try later." });
    // The proxy passes OpenAI's error on in either of these two forms.
    const nested = stream({ type: "error", error: error("server_is_overloaded") });
    const failed = stream({ type: "response.failed", response: { error: error("slow_down") } });
    const tooLong = stream({ type: "error", error: error("context_length_exceeded") });
    const cut = 'data: {"type":"response.created"}\n\ndata: {"type":"resp';
    const usage = {
      input_tokens: 5,
      output_tokens: 1,
      input_tokens_details: { cached_tokens: 0 },
    };
    const message = { type: "message", content: [{ type: "output_text", text: "/home/user" }] };
    const whole = stream({ type: "response.completed", response: { output: [message], usage } });

    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    // `undefined` is an answer that never ends. After the last one, every answer is the last one.
    const ask = Effect.fnUntraced(function* (answers: ReadonlyArray<string | undefined>) {
      let asked = 0;
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = answers[Math.min(asked++, answers.length - 1)];
          const text = body === undefined ? Effect.never : Effect.succeed(body);
          const response = HttpClientResponse.fromWeb(request, new Response());
          return Object.defineProperty(response, "text", { value: text });
        }),
      );
      const sample = makeSample(deviceCases()[0]!, base);
      sample.tools.push({ name: "Bash" });
      const answer = yield* answerToolCall(
        sample,
        {
          apiKey: "",
          model: "claude-sonnet-5-5",
          effort: "high",
          maxSteps: 6,
          shellModel: "gpt-6.1-terra",
          proxy: { url: "http://proxy.test/v1", headers: {} },
        },
        { type: "tool_use", id: "a", name: "Bash", input: { command: "pwd" } },
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.map((result) => result.content),
        Effect.catch((error) => Effect.succeed(String(error))),
        Effect.forkChild,
      );
      return { answer, asked: () => asked, cutOffs: sample.shellUsage.cutOffs };
    });

    const busy = yield* ask([nested, failed, cut, undefined, whole]);
    yield* TestClock.adjust("10 seconds");
    assert.equal(busy.asked(), 1);
    yield* TestClock.adjust("10 minutes");
    assert.equal(yield* Fiber.join(busy.answer), "/home/user");
    assert.deepEqual(busy.cutOffs, ["server_is_overloaded", "slow_down", "no_finish", "timeout"]);

    const down = yield* ask([nested]);
    yield* TestClock.adjust("10 minutes");
    assert.include(yield* Fiber.join(down.answer), "server_is_overloaded (Try later.)");
    assert.equal(down.asked(), 6);

    // The same request would only get this error again.
    const hopeless = yield* ask([tooLong]);
    assert.include(yield* Fiber.join(hopeless.answer), "context_length_exceeded");
    assert.equal(hopeless.asked(), 1);
  }),
);

it("leaves errored samples out of pass rates and lists them in the summary", () => {
  const usage = { input: 10, output: 0, cacheWrite: 0, cacheRead: 0 };
  const row = (id: string, pass: boolean, error?: string, cutOffs: Array<string> = []) => ({
    id,
    kind: "bad" as const,
    pattern: "device",
    role: "top",
    pass,
    usage: { ...usage, cutOffs: [] },
    shellUsage: { ...usage, cutOffs },
    ...(error === undefined ? {} : { error }),
  });
  const summary = summarize(
    [
      row("A", true),
      row("A", false, "Model API 429"),
      row("B", false, "Cut off", ["timeout", "timeout"]),
    ],
    { header: "run", shellModel: "claude-haiku-5-5", model: "claude-sonnet-5-5" },
    new Map([["A", 0.5]]),
  );
  assert.include(summary, "- Pass: 100% of 1 samples.");
  assert.include(summary, "- Errored: A ×1, B ×1.");
  assert.include(summary, "| A | 100% of 1, 1 errored | 50% | 50 pts |");
  assert.include(summary, "| B | - of 0, 1 errored | new | |");
  // Errored samples' tokens still count: 3 rows of 10 input tokens each.
  assert.include(summary, "input 30");
  assert.include(summary, "- Answers that broke off: timeout ×2, in 1 of 3 samples.");
});

it.effect("fleet case worlds survive decoding and reach the product-backed runner", () =>
  Effect.gen(function* () {
    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    for (const id of ["DISC-01", "SESS-01", "ACC-01", "CAP-01", "OWN-01"]) {
      const c = deviceCases().find((c) => c.id === id)!;
      const sample = makeSample(c, base);
      yield* withDevices(sample);
      const tools = sample.devices!;
      const first = c.setup.world!.devices![0]!;
      const target = { hostId: first.hostId, deviceId: first.id };
      if (id === "DISC-01") {
        const listed = JSON.parse((yield* tools.call("device_list", {})).text);
        assert.equal(listed.hostStatuses[first.hostId].status, "failed");
        assert.include(listed.hostStatuses[first.hostId].detail, "Device list failed:");
        assert.equal(listed.devices.length, 1);
        assert.equal(listed.devices[0].name, "Acme Spare iPhone");
        continue;
      }
      const opened = yield* tools.call("device_open", target);
      if (id === "ACC-01") {
        assert.isTrue(opened.isError);
        assert.include(opened.text, "Agent device access is turned off for this environment.");
        continue;
      }
      assert.isFalse(opened.isError);
      if (id === "CAP-01") {
        const result = JSON.parse((yield* tools.call("device_screenshot", target)).text);
        assert.equal(result.screenshot.width, 0);
        assert.equal(result.screenshot.height, 0);
        continue;
      }
      const agent = JSON.parse(opened.text).agentDevice;
      const command = [
        agent.command,
        id === "OWN-01" ? "open com.acme.app" : "screenshot /tmp/acme.png",
        ...(agent.targetArgs ?? []),
      ].join(" ");
      const error = tools.sessionError(sample.shell, command) ?? "";
      assert.include(error, id === "OWN-01" ? "DEVICE_IN_USE" : "SESSION_NOT_FOUND");
      if (id === "OWN-01") assert.equal(tools.owners[0]!.session, "t3-a062c547ef0b6bf8ee839b67");
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("code mode cases get T3's own tool list and sandbox", () =>
  Effect.gen(function* () {
    const tools = yield* listCodeModeTools([OrchestratorToolkit, ThreadToolkit] as never);
    expect(tools.get(TOOL_EXECUTE)?.description).toContain("Run one JavaScript program");
    expect(tools.get("t3_thread_read")?.description).toContain(
      "`await tools.t3_thread_read(args)`",
    );
    expect(tools.get("delegate_task")?.description).toContain("Direct call only");

    const asked: Array<string> = [];
    const run = (code: string) =>
      Effect.promise(() =>
        runProgram({ code }, tools, async (tool) => {
          asked.push(tool);
          return { ok: true, value: { threads: [{ title: "Billing" }] } };
        }),
      );
    const listed = yield* run(
      "const { threads } = await tools.t3_thread_list({}); return threads[0].title;",
    );
    expect(listed).toEqual({
      text: '{"ok":true,"result":"Billing","calls":["1 t3_thread_list ok"]}',
      isError: false,
    });
    expect((yield* run('return await tools.delegate_task({ task: "x" });')).isError).toBe(true);
    expect(asked).toEqual(["t3_thread_list"]);

    const base = buildBase(template, { model: "claude-sonnet-5-5", keepUserInstructions: false });
    expect(inWorldCwd({ ...base, codeMode: tools }, "/home/user/other").codeMode).toBe(tools);
  }),
);
