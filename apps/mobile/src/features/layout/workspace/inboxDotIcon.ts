import * as Base64 from "effect/encoding/Base64";

import { themeColorWithAlpha } from "../../../lib/mobileTheme";

type Point = readonly [x: number, y: number];
type Corner = readonly [x: number, y: number, radius: number];

/** Same box and tray as the SF Symbol at tab bar size, so the tray holds still as the dot comes and goes. */
const WIDTH = 33;
const HEIGHT = 24;
const CENTER = 16.3;
const DOT = { x: 24, y: 4.3, radius: 4.25, gap: 1.5 };
const SUB_ROWS = 4;
/** UIKit rests a symbol this much higher in the tab than an image of the same size. */
const SYMBOL_LIFT = 1 / 3;

/** Closed left-right symmetric outline from its left half, listed top to bottom. */
function outline(left: ReadonlyArray<Corner>): ReadonlyArray<Point> {
  const corners = [
    ...left,
    ...[...left].reverse().map(([x, y, radius]): Corner => [2 * CENTER - x, y, radius]),
  ];
  return corners.flatMap(([x, y, radius], index) => {
    if (radius === 0) return [[x, y] satisfies Point];
    const toward = ([toX, toY]: Corner): Point => {
      const step = radius / Math.hypot(toX - x, toY - y);
      return [x + (toX - x) * step, y + (toY - y) * step];
    };
    const [startX, startY] = toward(corners.at(index - 1)!);
    const [endX, endY] = toward(corners[(index + 1) % corners.length]!);
    return Array.from({ length: 9 }, (_, step): Point => {
      const t = step / 8;
      const near = (1 - t) ** 2;
      const far = t ** 2;
      const middle = 1 - near - far;
      return [near * startX + middle * x + far * endX, near * startY + middle * y + far * endY];
    });
  });
}

/** The left half of the tray's round dip, from its rim down to the center line. */
function dip(centerY: number, radius: number, rimY: number): ReadonlyArray<Corner> {
  const rim = Math.asin((rimY - centerY) / radius);
  return Array.from({ length: 9 }, (_, step): Corner => {
    const angle = rim + ((Math.PI / 2 - rim) * step) / 8;
    return [CENTER - radius * Math.cos(angle), centerY + radius * Math.sin(angle), 0];
  });
}

const BODY = outline([
  [9.3, 2.5, 1.8],
  [2.9, 10.3, 1.4],
  [2.9, 21.95, 3.5],
]);
const OPENING = outline([
  [10.1, 4.1, 1.4],
  [4.7, 10.95, 0.5],
  [13.75, 10.95, 0.7],
  ...dip(12, 2.5, 12.1),
]);
const FRONT = outline([[4.8, 20, 1.8], [4.8, 12.65, 0], ...dip(11.77, 4.48, 12.65)]);
const FILLED_OPENING = outline([
  [10.1, 4.1, 1.4],
  [4.4, 11.35, 0.5],
  [13.45, 11.35, 0.7],
  ...dip(12.42, 2.87, 12.5),
]);

/** Adds (or cuts, with a negative weight) the area `path` covers in each pixel. */
function cover(coverage: Float32Array, path: ReadonlyArray<Point>, scale: number, weight: number) {
  const width = WIDTH * scale;
  for (let row = 0; row < HEIGHT * scale * SUB_ROWS; row += 1) {
    const y = (row + 0.5) / SUB_ROWS / scale + SYMBOL_LIFT;
    const crossings: number[] = [];
    path.forEach(([fromX, fromY], index) => {
      const [toX, toY] = path[(index + 1) % path.length]!;
      if (fromY > y !== toY > y)
        crossings.push((fromX + ((y - fromY) / (toY - fromY)) * (toX - fromX)) * scale);
    });
    crossings.sort((a, b) => a - b);
    const start = Math.floor(row / SUB_ROWS) * width;
    for (let index = 0; index + 1 < crossings.length; index += 2) {
      const from = crossings[index]!;
      const to = crossings[index + 1]!;
      for (let x = Math.floor(from); x < Math.min(width, to); x += 1) {
        const area = Math.min(x + 1, to) - Math.max(x, from);
        coverage[start + x] = coverage[start + x]! + (area * weight) / SUB_ROWS;
      }
    }
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let low = 1;
  let high = 0;
  for (const byte of bytes) {
    low = (low + byte) % 65521;
    high = (high + low) % 65521;
  }
  return ((high << 16) | low) >>> 0;
}

const uint32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];

function chunk(type: string, data: ArrayLike<number>): number[] {
  const body = [...type].map((letter) => letter.charCodeAt(0)).concat(Array.from(data));
  return [...uint32(data.length), ...body, ...uint32(crc32(Uint8Array.from(body)))];
}

/** `rows` holds RGBA rows, each after its zero filter byte. One stored block fits 64 KB. */
function encodePng(width: number, height: number, rows: Uint8Array): Uint8Array {
  const { length } = rows;
  const stored = [0x78, 0x01, 1, length & 255, length >> 8, ~length & 255, (~length >> 8) & 255];
  return Uint8Array.from([
    ...PNG_SIGNATURE,
    ...chunk("IHDR", [...uint32(width), ...uint32(height), 8, 6, 0, 0, 0]),
    ...chunk("IDAT", stored.concat(Array.from(rows), uint32(adler32(rows)))),
    ...chunk("IEND", []),
  ]);
}

const rgb = (color: string) =>
  (themeColorWithAlpha(color, 1).match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);

/**
 * The inbox tab's tray with its urgent dot, as one image in its own colors. UIKit places a tab's
 * badge for a horizontal bar, so on the Duo's upright one it lands beside the tab above.
 */
export function inboxDotIcon(input: {
  readonly filled: boolean;
  readonly tint: string;
  readonly dot: string;
  readonly scale: number;
}) {
  const { scale } = input;
  const width = WIDTH * scale;
  const height = HEIGHT * scale;
  const tray = new Float32Array(width * height);
  cover(tray, BODY, scale, 1);
  cover(tray, input.filled ? FILLED_OPENING : OPENING, scale, -1);
  if (!input.filled) cover(tray, FRONT, scale, -1);

  const tint = rgb(input.tint);
  const dot = rgb(input.dot);
  const rows = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const distance = Math.hypot(x + 0.5 - DOT.x * scale, y + 0.5 - DOT.y * scale);
      const inside = (radius: number) => Math.min(1, Math.max(0, radius * scale - distance + 0.5));
      const dotAlpha = inside(DOT.radius);
      const trayAlpha = tray[y * width + x]! * (1 - inside(DOT.radius + DOT.gap));
      const at = y * (width * 4 + 1) + 1 + x * 4;
      rows.set(dotAlpha > 0 ? dot : tint, at);
      rows[at + 3] = Math.round(Math.min(1, Math.max(0, dotAlpha || trayAlpha)) * 255);
    }
  }
  return {
    uri: `data:image/png;base64,${Base64.encode(encodePng(width, height, rows))}`,
    width: WIDTH,
    height: HEIGHT,
    scale,
  };
}
