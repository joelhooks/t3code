import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { GitHubAgentCall } from "@t3tools/source-control-github/server/GitHubAgentCall";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AgentGitHubPush from "./AgentGitHubPush.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";
import samples from "./keySamples.json" with { type: "json" };
import * as OutgoingCommits from "./outgoingCommits.ts";
import * as PublicPushRules from "./publicPushRules.ts";

const HEADER = "\0sha\0one two\0Joel\0joel@example.com\0App\0app@example.com";
const joined = (...parts: ReadonlyArray<string>) => parts.join("");

describe("AgentGitHubPush", () => {
  const push = {
    host: "github.com",
    repository: "acme/web",
    branch: "feature",
    commit: "a".repeat(40),
    objects: "/repo/.git/objects",
  };
  const held = {
    host: "github.com",
    repository: "acme/web",
    token: Redacted.make("ghs_made-up"),
    credentialFingerprint: "made-up",
    call: { ended: false },
  };

  it.effect.each([
    ["no login", null, push],
    ["a login for another host", { ...held, host: "github.example.com" }, push],
    ["a login for another repository", { ...held, repository: "acme/other" }, push],
    ["a login that has ended", { ...held, call: { ended: true } }, push],
    ...["acme/..", "acme/.", "../web", "./web", "acme/web/../other", "acme/web?x", "acme"].map(
      (repository) =>
        [`the repository ${repository}`, { ...held, repository }, { ...push, repository }] as const,
    ),
    [
      "another host",
      { ...held, host: "github.example.com" },
      { ...push, host: "github.example.com" },
    ],
  ] as const)("starts no Git with %s", ([_, credential, asked]) =>
    Effect.gen(function* () {
      const started: Array<unknown> = [];
      const send = yield* AgentGitHubPush.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, {}),
            Layer.succeed(
              BuiltInDrivers.SourceControlDrivers,
              BuiltInDrivers.SourceControlDrivers.of(
                BuiltInDrivers.fromInstances([fakeSourceControlDriverInstance("github")]),
              ),
            ),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                started.push(command);
                return Effect.die("Git was started");
              }),
            ),
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      );
      const error = yield* send(asked).pipe(
        Effect.provideService(GitHubAgentCall, { credential }),
        Effect.flip,
      );
      expect(error.message).toContain("Nothing was pushed.");
      expect(started).toEqual([]);
    }),
  );
});

describe("the rules for a public push", () => {
  const check = PublicPushRules.checkPublicPush(
    PublicPushRules.publicPushRules({
      privateHostnames: ["wormhole", "quill"],
      hostContextOnly: ["quill"],
    }),
  );

  // In pieces, so that this file passes the rules itself.
  it.each([
    ["home-path", ["/Us", "ers/joel/notes"]],
    ["tailnet-domain", ["box.tail", "1234.ts", ".net"]],
    ["tailnet-ip", ["100", ".101.102.103"]],
    ["private-key", ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"]],
    ["github-token", ["ghs", "_", "a".repeat(36)]],
    ["github-token", ["github", "_pat_", "a".repeat(22)]],
    ["sk-key", ["sk-", "ant-", "a".repeat(20)]],
    ["slack-token", ["xox", "b-", "1".repeat(10)]],
    ["aws-key", ["AKI", "A", "Z".repeat(16)]],
    ["npm-token", ["npm", "_", "a".repeat(36)]],
    ["jwt", ["ey", "J", "a".repeat(8), ".ey", "J", "b".repeat(8), ".", "c".repeat(8)]],
    ["tailnet-hostname", ["see wormhole for it"]],
    ["tailnet-hostname", ["ssh -p 22 joel@quill"]],
    ["tailnet-hostname", ["quill:8080"]],
  ] as const)("finds %s in a line, a message and a path", (rule, parts) => {
    const text = `x ${joined(...parts)} y`;
    const ids = (found: ReadonlyArray<PublicPushRules.PublicPushFinding>) =>
      found.map((finding) => finding.rule);
    expect(ids(check.addedLine("sha", "a.txt", 1, text))).toEqual([rule]);
    expect(ids(check.message("sha", text))).toEqual([rule]);
    expect(ids(check.path("sha", text))).toEqual([rule]);
  });

  it.each([
    [".brain/a.md", "brain-path"],
    ["docs/.brain-private/a.md", "brain-path"],
    [".pi/state.json", "agent-state"],
    ["a/.agent/state.json", "agent-state"],
  ])("finds the path %s", (path, rule) => {
    expect(check.path("sha", path).map((finding) => finding.rule)).toEqual([rule]);
    expect(check.addedLine("sha", "a.txt", 1, path)).toEqual([]);
  });

  it("finds the server's own home folder, and leaves an example one alone", () => {
    const home = joined("/ho", "me/zorb");
    const found = (own: string) =>
      PublicPushRules.checkPublicPush(PublicPushRules.publicPushRules({}, own))
        .addedLine("sha", "a.txt", 1, `see ${home}/notes and /home/user/notes`)
        .map((finding) => finding.excerpt);
    expect(found(home)).toEqual([`${home}/`]);
    expect(found("/root")).toEqual([]);
  });

  // The push command of the people who run this server has the same patterns and samples.
  it("knows every key in the shared samples, and nothing that only looks like one", () => {
    const rulesIn = (parts: ReadonlyArray<string>) =>
      check.addedLine("sha", "a.txt", 1, parts.join("")).map((finding) => finding.rule);
    for (const { rule, parts } of samples.finds) {
      expect(rulesIn(parts), parts[0]).toContain(rule);
      const inMessage = check.message("sha", `see:\n${parts.join("")}\n`);
      expect(
        inMessage.map((finding) => finding.rule),
        parts[0],
      ).toContain(rule);
    }
    for (const parts of samples.leaves) expect(rulesIn(parts), parts[0]).toEqual([]);
  });

  it("finds a secret in a settings file by its name, which no path waives", () => {
    const foundIn = ({
      file,
      parts,
    }: {
      readonly file: string;
      readonly parts: ReadonlyArray<string>;
    }) => check.addedLine("sha", file, 1, parts.join(""));
    for (const sample of samples.settingsFinds) {
      const found = foundIn(sample);
      expect(
        found.map((finding) => finding.rule),
        sample.parts[0],
      ).toEqual(["env-secret"]);
      expect(found[0]!.excerpt).toMatch(/^[A-Z_]+=…$/);
      expect(PublicPushRules.isWaived(found[0]!, [sample.file, "**"])).toBe(false);
    }
    for (const sample of samples.settingsLeaves) expect(foundIn(sample), sample.file).toEqual([]);
    expect(check.path("sha", "apps/web/.env.production")).toHaveLength(1);
    expect(check.path("sha", "apps/web/.env.example")).toEqual([]);
  });

  it("leaves alone what only looks like it", () => {
    for (const text of ["the quill on my desk", "sk-short", "100.128.0.1", "/Users/", "xoxo-hello"])
      expect(check.addedLine("sha", "a.txt", 1, text)).toEqual([]);
  });
});

describe("outgoing commits", () => {
  const reading = () => {
    const seen = {
      commits: [] as Array<unknown>,
      messages: [] as Array<string>,
      added: [] as Array<{ readonly line: number; readonly text: string }>,
      unread: [] as Array<string>,
    };
    const reader = OutgoingCommits.readOutgoing({
      commit: (sha, { author, committer }, parents) =>
        seen.commits.push([sha, author.name, committer.name, parents]),
      message: (_, text) => seen.messages.push(text),
      path: () => {},
      addedLine: (_, __, line, text) => seen.added.push({ line, text }),
      unread: (_, what) => seen.unread.push(what),
    });
    return {
      seen,
      /** In pieces, as a pipe gives it. */
      write: (text: string) => {
        for (let at = 0; at < text.length; at += 60_001) reader.write(text.slice(at, at + 60_001));
      },
      end: reader.end,
    };
  };

  it("finds a secret anywhere in a line too long to hold, and goes on after it", () => {
    const secret = "SECRET-IN-THE-LINE";
    const readLong = (line: string) => {
      const { seen, write, end } = reading();
      write(`${HEADER}\nHello\n\0\n\ndiff --git a/a b/a\n@@ -0,0 +1,2 @@\n+${line}\n+after\n`);
      end();
      return seen;
    };
    // Where the first piece ends, which is the same whatever the line holds.
    const cut = readLong("x".repeat(900_000)).added[0]!.text.length;
    expect(cut).toBeLessThan(400_000);
    for (const at of [0, cut - secret.length, cut - 9, cut - 1, cut, cut + 40_000, 899_980]) {
      const seen = readLong(`${"x".repeat(at)}${secret}`.padEnd(900_000, "y"));
      expect(seen.commits).toEqual([["sha", "Joel", "App", 2]]);
      expect(seen.added.some(({ line, text }) => line === 1 && text.includes(secret))).toBe(true);
      expect(Math.max(...seen.added.map(({ text }) => text.length))).toBeLessThan(400_000);
      expect(seen.added.at(-1)).toEqual({ line: 2, text: "after" });
      expect(seen.unread).toEqual([]);
    }
  });

  it("counts off a long line that goes, and says when a message or a file was not read", () => {
    const { seen, write, end } = reading();
    write(`${HEADER}\n${"m".repeat(2_000_000)}\nmore\0\n\ndiff --git a/a b/a\n`);
    write(`@@ -1 +1 @@\n-${"x".repeat(900_000)}\n+new\n`);
    write("diff --git a/b b/b\nBinary files a/b and b/b differ\n");
    write(`${HEADER}\nNext\n\0\n`);
    end();
    expect(seen.added).toEqual([{ line: 1, text: "new" }]);
    expect(seen.unread).toEqual(["the message", "b"]);
    expect(seen.messages).toEqual(["", "Next\n"]);
  });

  it("lists what Git would compare, but not a submodule or a file that goes", () => {
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    const line = (modes: string, change: string) => `:${modes} ${a} ${b} ${change}`;
    expect(OutgoingCommits.objectsOf(line("100644 100644", 'M\t"a\\"b"'))).toEqual([
      [a, 'a"b'],
      [b, 'a"b'],
    ]);
    expect(OutgoingCommits.objectsOf(line("000000 100755", "A\tnew"))).toEqual([[b, "new"]]);
    expect(OutgoingCommits.objectsOf(line("100644 000000", "D\tgone"))).toEqual([]);
    expect(OutgoingCommits.objectsOf(line("160000 160000", "M\tpart"))).toEqual([]);
  });
});
