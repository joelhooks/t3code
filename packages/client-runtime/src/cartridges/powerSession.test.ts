import { describe, expect, it } from "vite-plus/test";

import {
  countAsOpenChat,
  countConnection,
  countReceived,
  takeReceived,
} from "../state/receivedCounts.ts";
import { phoneReport } from "./phoneReport.ts";
import { createPowerSession, type ObservedConnection, type PowerSnapshot } from "./powerSession.ts";

const START = Date.parse("2026-01-01T12:00:00.000Z");
const connected = (generation: number, confirmedResumes = 0): ObservedConnection => ({
  phase: "connected",
  generation,
  confirmedResumes,
});

const snapshot = (values: Partial<PowerSnapshot>): PowerSnapshot => ({
  battery: 0.5,
  pluggedIn: 0,
  lowPower: 0,
  thermal: 0,
  worstThermal: 0,
  thermalChanges: 0,
  nominalSeconds: 0,
  fairSeconds: 0,
  seriousSeconds: 0,
  criticalSeconds: 0,
  ...values,
});

function setup(saved: string | null = null, build = "1", process?: number) {
  let now = START;
  let disk = saved;
  const sent: Array<ReturnType<ReturnType<typeof createPowerSession>["read"]>> = [];
  const session = createPowerSession({
    device: "ios-phone",
    build,
    process,
    saved,
    now: () => now,
    save: (contents) => {
      disk = contents;
    },
    send: (summary) => sent.push(summary),
  });
  return {
    session,
    sent,
    disk: () => disk,
    pass: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

describe("UI counts in the power summary", () => {
  it("keeps fractional foreground time and taps by shape through a restart and seals the build", () => {
    const first = setup();
    first.session.returned();
    first.pass(0.3);
    first.session.screen("duo-folded");
    first.session.tap("tabs.home");
    first.pass(0.1);
    first.session.screen("duo-unfolded");
    first.session.tap("tabs.inbox");
    first.session.tap("tabs.inbox");
    first.pass(5.2);
    expect(first.session.read().ui?.screens["duo-unfolded"]?.seconds).toBe(5);
    first.session.left();
    first.pass(600);
    first.session.screen("duo-folded");
    first.session.returned();
    first.pass(0.4);
    first.session.left();

    const next = setup(first.disk());
    next.session.screen("duo-folded");
    next.session.returned();
    next.session.tap("top.search");
    next.pass(0.8);
    next.session.left();
    const screens = {
      "duo-folded": { seconds: 2, taps: { "tabs.home": 1, "top.search": 1 } },
      "duo-unfolded": { seconds: 5, taps: { "tabs.inbox": 2 } },
    };
    expect(next.session.read().ui).toEqual({ screens });
    const updated = setup(next.disk(), "2");
    expect(updated.sent).toMatchObject([{ build: "1", ui: { screens } }]);
    expect(updated.session.read()).not.toHaveProperty("ui");
    updated.session.screen("phone");
    updated.session.returned();
    updated.pass(3600);
    updated.session.left();
    expect(updated.sent[1]?.ui).toEqual({ screens: { phone: { seconds: 3600, taps: {} } } });
    expect(updated.session.read()).not.toHaveProperty("ui");
  });

  it("drops unknown and prototype keys on input and when sealing saved counters", () => {
    const { session, disk } = setup();
    session.screen("pad");
    session.returned();
    for (const id of [
      "secret",
      "top.back",
      "top.filter",
      "top.more",
      "constructor",
      "__proto__",
      "toString",
    ])
      session.tap(id);
    expect(session.read()).not.toHaveProperty("ui");
    session.tap("sidebar.thread-row");
    session.left();
    const saved = JSON.parse(disk()!);
    saved.ui.screens.pad.taps = {
      ...saved.ui.screens.pad.taps,
      secret: 1,
      constructor: 2,
      ["__proto__"]: 3,
      "card.ask": "private",
      "card.why": 0,
    };
    saved.ui.screens.secret = { seconds: 10, taps: {} };
    saved.ui.inbox = { answered: 1, bounced: 2, note: "private" };
    const restarted = setup(JSON.stringify(saved));
    expect(restarted.disk()).not.toMatch(/secret|private|constructor|__proto__/);
    const updated = setup(JSON.stringify(saved), "2");
    expect(updated.sent[0]?.ui).toEqual({
      screens: { pad: { seconds: 0, taps: { "sidebar.thread-row": 1 } } },
    });
  });

  it("counts only completed trips for the accepted item and never saves the visits", () => {
    const { session, disk, sent, pass } = setup();
    session.returned();
    session.inboxVisible();
    session.inboxChat("private item");
    session.inboxVisible();
    session.inboxAnswered("private item");
    expect(session.read().ui?.inbox).toEqual({ answered: 1, bounced: 1 });
    session.inboxAnswered("private item");
    session.inboxChat("private other");
    session.inboxVisible();
    session.inboxAnswered("private direct");
    session.inboxChat("private unfinished");
    session.inboxAnswered("private unfinished");
    session.left();
    expect(disk()).not.toContain("private");
    const next = setup(disk());
    next.session.inboxAnswered("private other");
    expect(next.session.read().ui?.inbox).toEqual({ answered: 5, bounced: 1 });
    session.returned();
    pass(3600);
    session.left();
    expect(sent[0]?.ui).toEqual({ screens: {}, inbox: { answered: 4, bounced: 1 } });
    expect(JSON.stringify(sent)).not.toContain("private");
    expect(session.read()).not.toHaveProperty("ui");
  });

  it("bounds outstanding visits and reports a direct answer without a bounce", () => {
    const { session } = setup();
    session.inboxAnswered("direct");
    expect(session.read().ui?.inbox).toEqual({ answered: 1, bounced: 0 });
    for (let n = 0; n <= 128; n++) session.inboxChat(String(n));
    session.inboxVisible();
    session.inboxAnswered("0");
    session.inboxAnswered("128");
    expect(session.read().ui?.inbox).toEqual({ answered: 3, bounced: 1 });
  });
});

describe("a phone session's counters", () => {
  it("sends one summary on leaving, at most once an hour, and loses nothing in between", () => {
    const { session, sent, pass } = setup();
    session.returned();
    pass(600);
    session.count("dictations");
    session.left();
    session.backgroundTime(5, ["message"]);
    pass(1_800);
    session.returned();
    expect(sent).toEqual([]);
    pass(1_300);
    session.count("dictations");
    session.count("charsIn", 5_000);
    session.left();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      device: "ios-phone",
      build: "1",
      foregroundSeconds: 1_900,
      backgroundSeconds: 5,
      leaves: 2,
      keptAwakeBy: { message: 1 },
      counts: { dictations: 2, charsIn: 5_000 },
    });
    session.returned();
    pass(60);
    session.left();
    expect(sent).toHaveLength(1);
    expect(session.read()).toMatchObject({ foregroundSeconds: 60, leaves: 1, counts: {} });
  });

  it("says whether each connection survived a time away, and how long its replacement took", () => {
    const { session, pass } = setup();
    session.returned();
    session.connection("kept", connected(1));
    session.connection("replaced", connected(1));
    session.connection("reopened", connected(4, 2));
    session.connection("host away", { phase: "backoff", generation: 1 });
    session.left();
    pass(40);
    session.returned();
    pass(0.02);
    session.connection("kept", connected(1, 1));
    // The screen went on showing "connected" while the new one was made.
    pass(0.48);
    session.connection("replaced", connected(2));
    session.connection("reopened", { phase: "connecting", generation: 5, confirmedResumes: 2 });
    pass(1.5);
    session.connection("reopened", connected(5, 2));
    // Only the first answer after a return counts.
    session.connection("kept", connected(2, 1));
    expect(session.read().returns).toEqual([
      { away: 40, kept: true, ms: 20, reconnecting: false },
      { away: 40, kept: false, ms: 500, reconnecting: false },
      { away: 40, kept: false, ms: 2_000, reconnecting: true },
    ]);
  });

  it("does not call a connection kept that was replaced while the app was away", () => {
    const { session, pass } = setup();
    session.returned();
    session.connection("host", connected(1));
    session.left();
    pass(3);
    session.connection("host", connected(2));
    pass(20);
    session.returned();
    session.connection("host", connected(2, 1));
    expect(session.read().returns).toEqual([{ away: 23, kept: false, ms: 0, reconnecting: false }]);
  });

  it("notes a connection that was not back before the person left again", () => {
    const { session, pass } = setup();
    session.returned();
    session.connection("host", connected(1));
    session.left();
    pass(90);
    session.returned();
    session.connection("host", { phase: "connecting", generation: 2 });
    pass(7);
    session.left();
    expect(session.read().returns).toEqual([
      { away: 90, kept: null, ms: 7_000, reconnecting: true },
    ]);
  });

  it("counts new connections by what made them necessary", () => {
    const { session, pass } = setup();
    session.returned();
    // The first connection after a start replaces nothing.
    session.connection("host", { phase: "connecting", generation: 1 });
    session.connection("host", connected(1));
    session.connection("host", { phase: "backoff", generation: 1, failure: "timeout" });
    session.connection("host", { ...connected(2), failure: null });
    session.left();
    pass(300);
    session.returned();
    session.connection("host", connected(3));
    pass(60);
    session.connection("host", connected(4));
    expect(session.read().reconnects).toEqual({ timeout: 1, return: 1, unknown: 1 });
  });

  it("tells a kill on screen from one in the background, and keeps the counters", () => {
    const first = setup();
    first.session.returned();
    first.session.count("memoryWarnings");
    first.pass(30);
    first.session.left();
    first.pass(600);

    const afterBackground = setup(first.disk());
    afterBackground.session.returned();
    expect(afterBackground.session.read()).toMatchObject({
      foregroundSeconds: 30,
      counts: { memoryWarnings: 1 },
      starts: [
        { endedIn: null, sameBuild: true },
        { endedIn: "background", sameBuild: true },
      ],
    });

    // The counters of the build before go out as they are, however new they are.
    const afterForeground = setup(afterBackground.disk(), "2");
    expect(afterForeground.sent).toMatchObject([
      { build: "1", foregroundSeconds: 30, counts: { memoryWarnings: 1 }, until: START },
    ]);
    expect(afterForeground.session.read()).toMatchObject({
      build: "2",
      foregroundSeconds: 0,
      counts: {},
    });
    expect(afterForeground.session.read().starts).toHaveLength(1);
    expect(afterForeground.session.read().starts.at(-1)).toEqual({
      endedIn: "foreground",
      sameBuild: false,
      quietSeconds: 0,
    });
  });

  it("adds up battery use on screen and away, but not around charging", () => {
    const { session, pass } = setup();
    const at = (battery: number, extra = {}) =>
      session.power(snapshot({ battery, ...extra }), session.asking());
    session.returned();
    at(0.8);
    pass(1_800);
    session.left();
    at(0.75, { worstThermal: 2, thermalChanges: 3 });
    pass(600);
    session.returned();
    at(0.74, { lowPower: 1, thermalChanges: 4 });
    pass(60);
    session.left();
    at(0.9, { pluggedIn: 1, thermalChanges: 4 });
    pass(60);
    session.returned();
    at(0.95, { thermalChanges: 4 });
    // A simulator knows no level.
    pass(60);
    session.left();
    at(-1, { thermalChanges: 4 });
    expect(session.read()).toMatchObject({
      batteryOnScreen: { percent: 5, seconds: 1_800 },
      batteryAway: { percent: 1, seconds: 600 },
      batteryNow: 95,
      lowPowerSeen: 1,
      worstThermal: 2,
      counts: { thermalChanges: 4 },
    });
  });

  it("reports when the phone gets hot, and when it cools down again", () => {
    const { session, pass } = setup();
    session.returned();
    expect(session.heat(0)).toBeNull();
    pass(600);
    expect(session.heat(1)).toBeNull();
    session.count("charsIn", 9_000);
    session.requests({ "GET homeSummary": 10 });
    pass(300);
    expect(session.heat(2)).toEqual({
      event: "heat",
      device: "ios-phone",
      build: "1",
      at: START + 900_000,
      from: "fair",
      to: "serious",
      seenLate: false,
      onScreenSeconds: 900,
      since: START,
      foregroundSeconds: 900,
      reconnects: {},
      counts: { charsIn: 9_000 },
      requests: { "GET homeSummary": 10 },
    });
    expect(session.heat(2)).toBeNull();
    pass(60);
    expect(session.heat(3)).toMatchObject({ from: "serious", to: "critical" });
    pass(30);
    expect(session.heat(1)).toMatchObject({ from: "critical", to: "fair" });
  });

  it("sees heat that came and went between two readings, and counts only time on screen", () => {
    const { session, pass } = setup();
    session.returned();
    session.power(snapshot({}), session.asking());
    pass(600);
    session.left();
    const visit = {
      worstThermal: 3,
      nominalSeconds: 400,
      seriousSeconds: 150,
      criticalSeconds: 50,
    };
    session.power(snapshot(visit), session.asking());
    pass(1_000);
    session.returned();
    session.power(snapshot({ nominalSeconds: 1_000 }), session.asking());
    expect(session.read()).toMatchObject({
      worstThermal: 3,
      heatSeconds: { nominal: 400, serious: 150, critical: 50 },
    });
  });

  it("does not count a stretch whose reading comes after the person is back", () => {
    const { session, pass } = setup();
    session.returned();
    session.power(snapshot({ battery: 0.8 }), session.asking());
    pass(1_800);
    session.left();
    // iOS freezes the app before the answer is there.
    const asked = session.asking();
    pass(3_600);
    session.returned();
    const askedNext = session.asking();
    session.power(snapshot({ battery: 0.6, nominalSeconds: 1_800, worstThermal: 1 }), asked);
    session.power(snapshot({ battery: 0.6 }), askedNext);
    expect(session.read()).toMatchObject({ batteryNow: 60, worstThermal: 1, heatSeconds: {} });
    expect(session.read()).not.toHaveProperty("batteryAway");
    expect(session.read()).not.toHaveProperty("batteryOnScreen");
    // The next stretch counts again.
    pass(600);
    session.left();
    session.power(snapshot({ battery: 0.55 }), session.asking());
    expect(session.read().batteryOnScreen).toEqual({ percent: 5, seconds: 600 });
  });

  it("notices on return that the phone got hot while the app was away", () => {
    const { session, pass } = setup();
    session.returned();
    expect(session.power(snapshot({}), session.asking())).toBeNull();
    session.left();
    pass(120);
    session.returned();
    expect(session.power(snapshot({ thermal: 2 }), session.asking())).toMatchObject({
      from: "nominal",
      to: "serious",
      seenLate: true,
      onScreenSeconds: 0,
    });
  });

  it("sends only a few heat reports a day, also after a restart, but still a critical one", () => {
    const { session, pass, disk } = setup();
    session.returned();
    const sent = [];
    for (let n = 0; n < 20; n++) {
      pass(300);
      sent.push(session.heat(n % 2 === 0 ? 2 : 1));
    }
    expect(sent.filter((event) => event !== null)).toHaveLength(6);
    expect(session.read().counts.heatReportsLeftOut).toBe(14);
    const next = setup(disk());
    next.session.returned();
    expect(next.session.heat(2)).toBeNull();
    expect(next.session.heat(3)).not.toBeNull();
    next.pass(25 * 60 * 60);
    expect(next.session.heat(2)).not.toBeNull();
  });

  it("keeps the most frequent requests by name", () => {
    const { session } = setup();
    session.requests({
      often: 40,
      ...Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`rare${n}`, 1])),
    });
    session.requests({ often: 2 });
    const { requests } = session.read();
    expect(requests.often).toBe(42);
    expect(Object.keys(requests)).toHaveLength(26);
    expect(requests.other).toBe(16);
  });

  it("adds up what came in by kind and by server, without a name of anything", () => {
    const { session, sent, pass, disk } = setup();
    let time = 0;
    let charsIn = 0;
    const socket = (environmentId: string) => {
      const counting = countReceived(environmentId, () => time);
      return {
        request: counting.request,
        receive: (...messages: ReadonlyArray<string | Uint8Array>) => {
          for (const message of messages) {
            charsIn += message.length;
            counting.message(message);
          }
          return messages.reduce((sum, message) => sum + message.length, 0);
        },
      };
    };
    const chunk = (id: number, value: object) =>
      JSON.stringify({ _tag: "Chunk", requestId: id, values: [value] });
    const add = (allChars = charsIn) => {
      session.received(takeReceived((id) => (id === "env-secret" ? "2" : "1"), allChars));
      charsIn = 0;
    };
    takeReceived(String);
    session.returned();

    const near = socket("env-near");
    near.request("1", "orchestration.subscribeThread", { threadId: "thread-secret" });
    near.request("2", "orchestration.subscribeThread", { threadId: "thread-home" });
    near.request("3", "subscribeServerConfig", {});
    near.request("4", "secret.method", {});
    near.request("5", "orchestration.getThreadFamily", {});
    near.request("6", "orchestration.subscribeShell", {});
    const load = near.receive(chunk(1, { kind: "snapshot", text: "secret text" }));
    const config = chunk(3, { type: "snapshot", config: "x".repeat(200) });
    // Sent in parts, with another connection's message in between.
    const parts = near.receive(`\u001e${config.slice(0, 90)}`, `\u001e${config.slice(90, 150)}`);
    const far = socket("env-secret");
    const unknown = far.receive(chunk(1, { kind: "event" }), new Uint8Array(7), "not a message");
    const lastPart = near.receive(config.slice(150));
    time = 60_000;
    const changes = near.receive(chunk(3, { type: "hostPressureUpdated" }));
    const list = near.receive(chunk(6, { kind: "snapshot" }));
    const row = near.receive(chunk(6, { kind: "thread.patched" }));
    const closeChat = countAsOpenChat("thread-secret");
    const text = near.receive(chunk(1, { kind: "text-delta", chunk: "secret" }));
    const events = near.receive(chunk(1, { kind: "event" }), chunk(1, { kind: "event" }));
    const home = near.receive(chunk(2, { kind: "event" }));
    closeChat();
    const behind = near.receive(chunk(1, { kind: "event" }));
    const heartbeat = near.receive('{"_tag":"Pong"}');
    const exit = JSON.stringify({ _tag: "Exit", requestId: "5", exit: {} });
    const family = near.receive(exit);
    // The request is over, so nothing is known about its id any more.
    const late = near.receive(exit) + near.receive(chunk(4, { kind: "event" }));
    countConnection("env-near", "return");
    const total = charsIn;
    add(charsIn + 11);
    countConnection("env-near", "return");
    countConnection("env-secret", "silent");
    const more = near.receive('{"_tag":"Pong"}');
    add();
    session.count("charsIn", total + 11 + more);

    const first = (chars: number, messages: number) => ({
      firstChars: chars,
      firstMessages: messages,
      laterChars: 0,
      laterMessages: 0,
    });
    const later = (chars: number, messages: number) => ({
      firstChars: 0,
      firstMessages: 0,
      laterChars: chars,
      laterMessages: messages,
    });
    const { received, counts } = session.read();
    expect(received).toEqual({
      kinds: {
        other: { firstChars: unknown, firstMessages: 3, laterChars: late, laterMessages: 2 },
        heartbeat: later(heartbeat + more, 2),
        config: first(parts + lastPart, 1),
        configChanges: later(changes, 1),
        list: later(list, 1),
        listChanges: later(row, 1),
        openChatText: later(text, 1),
        openChatEvents: later(events, 2),
        otherChatLoad: first(load, 1),
        otherChatEvents: later(home + behind, 2),
        chatReads: later(family, 1),
        unseen: later(11, 0),
      },
      servers: {
        "1": { chars: total - unknown + more, made: { return: 2 } },
        "2": { chars: unknown, made: { silent: 1 } },
      },
    });
    const sum = Object.values(received.kinds).reduce(
      (chars, kind) => chars + kind.firstChars + kind.laterChars,
      0,
    );
    expect(sum).toBe(counts.charsIn);
    expect(JSON.stringify(received)).not.toMatch(/secret|env-|thread-/);

    // Kept over a restart, sent once, and then from zero.
    const next = setup(disk());
    session.left();
    expect(setup(disk()).session.read().received).toEqual(received);
    expect(next.session.read().received).toEqual({ kinds: {}, servers: {} });
    session.returned();
    pass(3_700);
    session.left();
    expect(sent[0]?.received).toEqual(received);
    expect(session.read().received).toEqual({ kinds: {}, servers: {} });
  });

  it("goes on from counters that a version before it saved", () => {
    const first = setup();
    first.session.returned();
    first.session.left();
    const { received: _received, ...before } = JSON.parse(first.disk()!) as Record<string, unknown>;
    const { session } = setup(JSON.stringify(before));
    countConnection("env-near", "closed");
    session.received(takeReceived(() => "1"));
    expect(session.read()).toMatchObject({
      leaves: 1,
      received: { kinds: {}, servers: { "1": { chars: 0, made: { closed: 1 } } } },
    });
  });

  it("tells a restart of JavaScript from a new start of the app", () => {
    const first = setup(null, "1", 111);
    const reloaded = setup(first.disk(), "1", 111);
    const killed = setup(reloaded.disk(), "1", 222);
    expect(killed.session.read().starts.map((start) => start.onlyJavaScript)).toEqual([
      undefined,
      true,
      false,
    ]);
  });

  it("starts over from an unreadable file", () => {
    const { session } = setup('{"since": 12');
    session.returned();
    session.left();
    expect(session.read()).toMatchObject({ leaves: 1, starts: [{ endedIn: null }] });
  });
});

describe("a report from iOS", () => {
  it("passes on numbers and known words, and nothing else", () => {
    expect(
      phoneReport({
        id: "local-id",
        kind: "day",
        from: START,
        until: START + 1,
        build: "202612241102",
        cpuSeconds: 812.5,
        cellularDownMB: 40,
        exitsOnScreen: { memoryLimit: 2, "a path /private/x": 1, watchdog: "3" },
        somethingNew: 5,
        note: "text from a thread",
      }),
    ).toEqual({
      event: "day",
      from: START,
      until: START + 1,
      build: "202612241102",
      cpuSeconds: 812.5,
      cellularDownMB: 40,
      exitsOnScreen: { memoryLimit: 2 },
    });
    expect(
      phoneReport({
        id: "local-id",
        kind: "problems",
        build: "202612241102",
        mixedBuilds: 1,
        hangs: 1,
        crashes: [
          {
            build: "202612232349",
            exceptionType: 10,
            signal: 9,
            reason:
              "Namespace SPRINGBOARD, Code 0x8badf00d <RBSTerminateContext| explanation:scene-update /private/var/x>",
            stack: "secret",
          },
          { build: "a name", reason: "words only" },
        ],
      }),
    ).toEqual({
      event: "problems",
      build: "202612241102",
      mixedBuilds: 1,
      hangs: 1,
      crashes: [
        {
          build: "202612232349",
          exceptionType: 10,
          signal: 9,
          reason: "SPRINGBOARD 0x8badf00d",
        },
        {},
      ],
    });
    expect(phoneReport({ kind: "else" })).toBeNull();
    expect(phoneReport("text")).toBeNull();
  });
});
