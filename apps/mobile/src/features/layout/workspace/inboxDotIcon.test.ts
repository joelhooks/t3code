import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import { inboxDotIcon } from "./inboxDotIcon";

/** Reads the image back as a decoder would. Inflating checks the stored block and its checksum. */
function decode(uri: string) {
  const png = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
  const chunks = new Map<string, Buffer>();
  for (let at = 8; at < png.length;) {
    const end = at + 8 + png.readUInt32BE(at);
    expect(png.readUInt32BE(end)).toBe(NodeZlib.crc32(png.subarray(at + 4, end)));
    chunks.set(png.toString("latin1", at + 4, at + 8), png.subarray(at + 8, end));
    at = end + 4;
  }
  const width = chunks.get("IHDR")!.readUInt32BE(0);
  const height = chunks.get("IHDR")!.readUInt32BE(4);
  const rows = NodeZlib.inflateSync(chunks.get("IDAT")!);
  expect(rows.length).toBe((width * 4 + 1) * height);
  return {
    width,
    height,
    pixel: (x: number, y: number) => {
      const start = y * (width * 4 + 1) + 1 + x * 4;
      return [...rows.subarray(start, start + 4)];
    },
  };
}

describe("inboxDotIcon", () => {
  it.each([2, 3])("draws a decodable tray with a red dot at %dx", (scale) => {
    for (const filled of [false, true]) {
      const icon = inboxDotIcon({ filled, tint: "rgb(245, 194, 231)", dot: "#ff4245", scale });
      const image = decode(icon.uri);
      expect([image.width, image.height]).toEqual([icon.width * scale, icon.height * scale]);
      expect(image.pixel(24 * scale, 4 * scale)).toEqual([255, 66, 69, 255]);
      expect(image.pixel(16 * scale, 21 * scale)).toEqual([245, 194, 231, 255]);
      expect(image.pixel(8 * scale, 17 * scale)[3]).toBe(filled ? 255 : 0);
      expect(image.pixel(0, 0)[3]).toBe(0);
    }
  });
});
