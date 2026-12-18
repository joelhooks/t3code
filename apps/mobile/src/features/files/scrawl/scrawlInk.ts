export type ScrawlTool = "scroll" | "pen" | "arrow";
export type ScrawlViewport = {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  readonly width: number;
  readonly height: number;
};

type Point = { readonly x: number; readonly y: number };
type Bounds = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

export type InkMark = {
  readonly id: number;
  readonly tool: Exclude<ScrawlTool, "scroll">;
  readonly start: Point;
  readonly end: Point;
  readonly path: string;
  readonly bounds: Bounds;
  readonly zoom: number;
  readonly samples: number;
};

export const MAX_MARKS = 128;
const MAX_SAMPLES = 2048;

const coords = (p: Point) => `${p.x.toFixed(2)} ${p.y.toFixed(2)}`;

function bounds(a: Point, b: Point): Bounds {
  return {
    left: Math.min(a.x, b.x),
    top: Math.min(a.y, b.y),
    right: Math.max(a.x, b.x),
    bottom: Math.max(a.y, b.y),
  };
}

function extend(box: Bounds, p: Point): Bounds {
  return {
    left: Math.min(box.left, p.x),
    top: Math.min(box.top, p.y),
    right: Math.max(box.right, p.x),
    bottom: Math.max(box.bottom, p.y),
  };
}

// Native content offsets are post-zoom. Store the actual mark in unzoomed document coordinates.
export function pagePoint(page: ScrawlViewport, local: Point): Point {
  return {
    x: (page.x + Math.min(page.width, Math.max(0, local.x))) / page.zoom,
    y: (page.y + Math.min(page.height, Math.max(0, local.y))) / page.zoom,
  };
}

export function beginMark(id: number, tool: InkMark["tool"], start: Point, zoom: number): InkMark {
  return {
    id,
    tool,
    start,
    end: start,
    zoom,
    bounds: bounds(start, start),
    samples: 1,
    path: `M${coords(start)}l0.01 0`,
  };
}

export function moveMark(mark: InkMark, end: Point): InkMark {
  const { start, zoom } = mark;
  if (mark.tool === "pen") {
    if (
      mark.samples >= MAX_SAMPLES ||
      Math.hypot(end.x - mark.end.x, end.y - mark.end.y) * zoom < 1.25
    )
      return mark;
    return {
      ...mark,
      end,
      path: `${mark.path}L${coords(end)}`,
      bounds: extend(mark.bounds, end),
      samples: mark.samples + 1,
    };
  }
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length * zoom < 5) return beginMark(mark.id, mark.tool, start, zoom);
  const scale = Math.min(18 / zoom / length, 0.45);
  const base = { x: end.x - dx * scale, y: end.y - dy * scale };
  const wing = (side: number) => ({
    x: base.x + dy * scale * side,
    y: base.y - dx * scale * side,
  });
  const a = wing(0.55);
  const b = wing(-0.55);
  return {
    ...mark,
    end,
    bounds: extend(extend(bounds(start, end), a), b),
    path: `M${coords(start)}L${coords(end)}M${coords(a)}L${coords(end)}L${coords(b)}`,
    samples: 2,
  };
}

export function visibleMarks(marks: readonly InkMark[], page: ScrawlViewport) {
  return marks.filter(({ bounds: box, zoom }) => {
    const margin = 3 / zoom;
    return (
      (box.right + margin) * page.zoom >= page.x &&
      (box.left - margin) * page.zoom <= page.x + page.width &&
      (box.bottom + margin) * page.zoom >= page.y &&
      (box.top - margin) * page.zoom <= page.y + page.height
    );
  });
}
