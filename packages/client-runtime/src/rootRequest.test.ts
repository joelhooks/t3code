import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  rootRequestCommand,
  rootRequestFailureMessage,
  rootRequestText,
  rootSetupLines,
  rootSetupState,
  type SentRootApproval,
  sentRootApprovalMessage,
} from "./rootRequest.ts";
import {
  approveRootRequest,
  type ConnectionLoss,
  declineRootRequest,
  nextConnectionLoss,
} from "./state/rootRequest.ts";

const phone = {
  publicKey: "BK1U",
  fingerprint: "aa",
  fingersChanged: false,
  machineId: "11",
  machine: "atlas",
};
const machine = { machineId: "11", machine: "atlas", fingerprint: "aa" };
const answer = (identity?: typeof machine) => ({
  data: identity === undefined ? null : { identity },
  failure: null,
});

it("spells out characters on the card that would turn or hide the agent's words", () => {
  expect(rootRequestText("safe \u202Etoor sa mr\u200B one\u2028two\u2066")).toBe(
    "safe <U+202E>toor sa mr<U+200B> one<U+2028>two<U+2066>",
  );
  expect(rootRequestText("a\u00A0b\u3000c\u3164d\u034Fe\uE000f\u0378g\uD800")).toBe(
    "a<U+00A0>b<U+3000>c<U+3164>d<U+034F>e<U+E000>f<U+0378>g<U+D800>",
  );
  expect(rootRequestText(" one two  three ")).toBe("<U+0020>one two <U+0020>three<U+0020>");
  expect(rootRequestText("Redémarre acme-web, אתחול")).toBe("Redémarre acme-web, אתחול");
  expect(rootRequestCommand({ program: "/usr/bin/true", args: ["a b", "c\u202Ed"] })).toBe(
    '/usr/bin/true "a b" c<U+202E>d',
  );
  expect(rootRequestCommand({ program: "/usr/bin/true", args: ["", " x", "y\u00A0"] })).toBe(
    '/usr/bin/true "" "<U+0020>x" "y<U+00A0>"',
  );
});

// On purpose the one difference from the iPhone's sheet, which spells out every selector.
it("leaves the selector of an emoji alone, and only that one", () => {
  expect(rootRequestText("thanks ❤️, 🗑️")).toBe("thanks ❤️, 🗑️");
  expect(rootRequestText("a\uFE0F 1\uFE0F ❤️\uFE0F")).toBe("a<U+FE0F> 1<U+FE0F> ❤️<U+FE0F>");
});

describe("answering from the phone", () => {
  const NOT_KNOWN = "No reply from the machine. It isn't known whether the command ran.";
  type Reply = AsyncResult.Success<undefined> | AsyncResult.Failure<never, unknown>;
  const refusal = (reason: string) => AsyncResult.fail({ _tag: "RootRequestError", reason });
  const setup = (...replies: ReadonlyArray<Reply>) => {
    const registry = AtomRegistry.make();
    const sentAtom = Atom.make<SentRootApproval | null>(null).pipe(Atom.keepAlive);
    const left = [...replies];
    const input = {
      registry,
      sentAtom,
      send: async () => left.shift()!,
      phase: () => "connected" as const,
      resolve: mSource,
    };
    return {
      approve: () => approveRootRequest({ ...input, signature: "MEUC" }),
      decline: () => declineRootRequest(input),
      /** What a card says that was closed and opened again. */
      reopened: () => sentRootApprovalMessage(registry.get(sentAtom), null),
      signature: () => registry.get(sentAtom)?.signature ?? null,
    };
  };

  it("keeps an approval without a reply for sending it again", async () => {
    const card = setup(AsyncResult.fail("gone"));
    expect(await card.approve()).toBeNull();
    expect(card.reopened()).toBe(NOT_KNOWN);
    expect(card.signature()).toBe("MEUC");
  });

  it.each([
    ["ended", null],
    ["already_answered", null],
    ["record_failed", "MEUC"],
  ])("never turns the clear reply %s into an unknown result", async (reason, signature) => {
    const card = setup(refusal(reason), AsyncResult.success(undefined));
    expect(await card.approve()).not.toBeNull();
    expect(card.reopened()).toBeNull();
    expect(card.signature()).toBe(signature);
    expect(await card.decline()).toBeNull();
    expect(card.signature()).toBeNull();
  });

  it("ends the request with a no after a lost approval", async () => {
    const card = setup(AsyncResult.fail("gone"), AsyncResult.success(undefined));
    await card.approve();
    expect(await card.decline()).toBeNull();
    expect(card.reopened()).toBeNull();
  });

  it("says that the command may have run when the approval arrived before the no", async () => {
    const card = setup(AsyncResult.fail("gone"), refusal("already_answered"));
    await card.approve();
    expect(await card.decline()).toBe(
      "Your approval had already arrived. The command may have run.",
    );
    expect(card.signature()).toBeNull();
  });

  it("needs a new touch to approve after a no that got no reply either", async () => {
    const card = setup(AsyncResult.fail("gone"), AsyncResult.fail("gone"));
    await card.approve();
    expect(await card.decline()).toBeNull();
    expect(card.signature()).toBeNull();
    expect(card.reopened()).toBe(NOT_KNOWN);
  });
});

describe("setting up the phone for root commands", () => {
  it.each([
    ["ready", phone, machine],
    ["no-answer", phone, undefined],
    ["no-answer", { ...phone, machineId: undefined }, undefined],
    ["other-key", phone, { ...machine, fingerprint: "bb" }],
    ["other-key", phone, { ...machine, fingerprint: "bb", machineId: "22" }],
    ["confirm", phone, { ...machine, machineId: "22" }],
    ["confirm", { ...phone, machineId: undefined }, machine],
    ["hand-over", { ...phone, machineId: undefined }, { ...machine, fingerprint: "bb" }],
    ["hand-over", phone, { machineId: "", machine: "", fingerprint: "" }],
    ["fingers-changed", { ...phone, fingersChanged: true }, machine],
    ["key-gone", { fingersChanged: false, machineId: "11" }, { ...machine, fingerprint: "" }],
    ["no-key", null, machine],
  ] as const)("is %s", (state, key, identity) => {
    const { machineId, ...rest } = key ?? { fingersChanged: false, machineId: undefined };
    const phoneKey = key === null ? null : machineId === undefined ? rest : { ...rest, machineId };
    expect(rootSetupState(phoneKey, answer(identity), false)).toBe(state);
  });

  it.each([
    ["ready", machine],
    ["confirm", { ...machine, machineId: "22" }],
  ])(
    "drops an answer that said %s once a check fails or the machine is gone",
    (state, identity) => {
      const check = answer(identity);
      expect(rootSetupState(phone, check, false)).toBe(state);
      expect(rootSetupState(phone, check, true)).toBe("no-answer");
      expect(
        rootSetupState(phone, { ...check, failure: { _tag: "RootRequestError" } }, false),
      ).toBe("no-answer");
    },
  );

  it.each([
    ["first", [undefined, machine], ["no-answer", "ready"]],
    ["last", [machine, undefined], ["ready", "no-answer"]],
  ] as const)(
    "never calls an offline machine ready when it is %s in the list",
    (_, list, states) => {
      expect(list.map((identity) => rootSetupState(phone, answer(identity), false))).toEqual(
        states,
      );
    },
  );

  it.each([
    [
      "failed attempts don't move it",
      [
        { connected: true, proof: "1:0", leftAt: null, at: 10 },
        { connected: false, proof: "1:0", leftAt: null, at: 20 },
        { connected: false, proof: "2:0", leftAt: null, at: 90 },
      ],
      20,
    ],
    [
      "a phone that was away found it dead",
      [
        { connected: true, proof: "1:0", leftAt: null, at: 10 },
        { connected: true, proof: "1:0", leftAt: 15, at: 15 },
        { connected: false, proof: "1:0", leftAt: 15, at: 90 },
      ],
      15,
    ],
    [
      "it answered again after the phone was away",
      [
        { connected: true, proof: "1:0", leftAt: null, at: 10 },
        { connected: true, proof: "1:0", leftAt: 15, at: 15 },
        { connected: true, proof: "1:1", leftAt: 15, at: 40 },
        { connected: false, proof: "1:1", leftAt: 15, at: 90 },
      ],
      90,
    ],
    ["nobody saw it go", [{ connected: false, proof: "1:0", leftAt: 15, at: 90 }], 0],
  ])("times a lost connection: %s", (_, steps, since) => {
    expect(steps.reduce<ConnectionLoss | null>(nextConnectionLoss, null)?.since).toBe(since);
  });

  it("blames the permission only while the machine is connected", () => {
    const failure = { _tag: "EnvironmentAuthorizationError" };
    expect(rootRequestFailureMessage(failure, "connected")).toBe(
      "This connection does not have permission to handle root commands.",
    );
    for (const phase of ["offline", "reconnecting", "error", undefined] as const)
      expect(rootRequestFailureMessage(failure, phase)).toBe(
        "No reply from the machine. Try again.",
      );
  });

  it("builds the lines from a plain host name and path", () => {
    expect(
      rootSetupLines({ hostname: "atlas-2", keyFile: "/home/user/.t3/phone-key.pub" }),
    ).toEqual({
      atMachine: "/usr/bin/sudo /usr/local/bin/rat-sudo enroll /home/user/.t3/phone-key.pub",
      fromLaptop:
        "ssh -t atlas-2 /usr/bin/sudo /usr/local/bin/rat-sudo enroll /home/user/.t3/phone-key.pub",
    });
  });

  it.each([
    "",
    "-oProxyCommand=x",
    "a b",
    "a;b",
    "a\nb",
    "a$(b)",
    "a`b`",
    "u@host",
    "h\u0456st",
    "a/b",
    "atlas.example-net",
    ".atlas",
    "atlas.",
    "203.0.113.7",
    "3405803783",
    "0xCB007107",
  ])("shows only the line for the machine itself for the host name %j", (hostname) => {
    expect(rootSetupLines({ hostname, keyFile: "/key.pub" })).toEqual({
      atMachine: "/usr/bin/sudo /usr/local/bin/rat-sudo enroll /key.pub",
      fromLaptop: null,
    });
  });

  it.each([
    "",
    "key.pub",
    "~/key.pub",
    "/a b",
    "/a;b",
    "/a\nb",
    "/a\n",
    "/$(b)",
    "/a'b",
    "/a&&b",
    "/\u00E9",
  ])("shows no line for the path %j", (keyFile) => {
    expect(rootSetupLines({ hostname: "atlas", keyFile })).toBeNull();
  });
});
