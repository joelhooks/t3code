import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { asDirectSend, directSends, whileSending } from "./directSends.ts";

it.effect("counts a send from its start until it succeeds, fails or is given up", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const seen: number[] = [];
    const stop = directSends.subscribe(() => seen.push(directSends.count()));
    const answered = yield* Deferred.make<string>();
    const answer = asDirectSend({ label: "answer", run: () => Deferred.await(answered) });
    const refused = asDirectSend({
      label: "refused",
      run: () => Effect.fail("refused"),
      permission: "answer",
    });
    assert.equal(refused.permission, "answer");

    const sending = yield* Effect.forkChild(answer.run(registry, {}), { startImmediately: true });
    const abandoned = yield* Effect.forkChild(answer.run(registry, {}), { startImmediately: true });
    assert.equal(directSends.count(), 2);
    yield* Fiber.interrupt(abandoned);
    assert.equal(directSends.count(), 1);
    assert.equal(yield* Effect.flip(refused.run(registry, {})), "refused");
    assert.equal(directSends.count(), 1);
    yield* Deferred.succeed(answered, "yes");
    assert.equal(yield* Fiber.join(sending), "yes");
    assert.equal(directSends.count(), 0);

    yield* Effect.promise(() => whileSending(Promise.reject(new Error("offline"))).catch(() => {}));
    assert.equal(directSends.count(), 0);
    assert.deepEqual(seen, [1, 2, 1, 2, 1, 0, 1, 0]);
    stop();
  }),
);
