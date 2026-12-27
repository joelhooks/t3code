import { expect, it } from "vite-plus/test";

import { nativeHeaderScrollEdgeEffects } from "./scrollEdgeEffects";

it.each([
  ["ios", "25.4", "automatic"],
  ["ios", "26.0", "soft"],
  ["ios", "27.1", "soft"],
  ["ios", "27.2", "soft"],
  ["ios", "27.3", "automatic"],
  ["ios", "27.3.1", "automatic"],
  ["ios", "27.10", "automatic"],
  ["ios", "28.0", "automatic"],
  ["android", "26", "automatic"],
])("uses the expected top edge on %s %s", (os, version, expected) => {
  expect(nativeHeaderScrollEdgeEffects(os, version).top).toBe(expected);
});
