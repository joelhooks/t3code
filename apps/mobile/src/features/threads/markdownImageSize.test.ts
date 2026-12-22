import { expect, it } from "vite-plus/test";

import {
  getCachedDecodedImageSize,
  rememberDecodedImageSize,
  resolveSvgImageSize,
} from "./markdownImageSize";

it("derives the missing SVG dimension from the viewBox aspect ratio", () => {
  expect(resolveSvgImageSize({ width: "48", viewBox: "0 0 24 24" })).toEqual({
    width: 48,
    height: 48,
  });
  expect(resolveSvgImageSize({ height: "100", viewBox: "0 0 200 50" })).toEqual({
    width: 400,
    height: 100,
  });
});

it("caches the first decoded image size per key and evicts least-recently-used entries", () => {
  rememberDecodedImageSize("lru-first", { width: 970, height: 567 });
  rememberDecodedImageSize("lru-first", { width: 969, height: 567 });
  expect(getCachedDecodedImageSize("lru-first")).toEqual({ width: 970, height: 567 });

  rememberDecodedImageSize("lru-second", { width: 100, height: 200 });
  // Touch lru-first so lru-second becomes the oldest entry before filling the 500-entry cap.
  expect(getCachedDecodedImageSize("lru-first")).toEqual({ width: 970, height: 567 });
  for (let i = 0; i < 499; i += 1) {
    rememberDecodedImageSize(`lru-fill-${i}`, { width: 200, height: 100 });
  }
  expect(getCachedDecodedImageSize("lru-second")).toBeNull();
  expect(getCachedDecodedImageSize("lru-first")).toEqual({ width: 970, height: 567 });
});
