import { expect, it } from "vite-plus/test";

import { advanceVoiceScope, INITIAL_VOICE_SCOPE_LEVEL } from "./scope.ts";

it("keeps sustained speech above the room floor and falls silent between phrases", () => {
  let level = { ...INITIAL_VOICE_SCOPE_LEVEL, roomDb: -50 };
  for (let elapsed = 0; elapsed < 30_000; elapsed += 50) {
    level = advanceVoiceScope(level, -22, 50);
  }
  expect(level.energy).toBeGreaterThan(0.45);
  expect(advanceVoiceScope(level, -50, 50).energy).toBe(0);
});
