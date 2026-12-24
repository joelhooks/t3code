import type {
  PortfolioManagerLink,
  PortfolioSnapshotResponse,
  PortfolioWorkstream,
} from "@t3tools/contracts/portfolio";

/** A 680pt pane, less the page's gutters. */
const TWO_COLUMN_MIN_WIDTH = 640;
const COLUMN_GAP = 20;
const TABLE_MIN_WIDTH = 450;
/** Padding and border on both sides of a stacked row. */
const CARD_INSET = 34;
/** Everything in a quota table row except the provider name and the burn line. */
const TABLE_FIXED_WIDTH = 296;
const TARGET_LABEL_WIDTH = 34;
const MAX_BURN_POINTS = 24;

export function hasPortfolio(
  snapshot: PortfolioSnapshotResponse | null,
): snapshot is PortfolioSnapshotResponse {
  return snapshot !== null && (snapshot.workstreams.length > 0 || snapshot.providers.length > 0);
}

export interface PortfolioLayout {
  readonly twoColumns: boolean;
  readonly projectsWidth: number;
  /** Below this a row stacks its cells instead of squeezing them into table columns. */
  readonly table: boolean;
  readonly burnWidth: number;
}

export function portfolioLayout(input: {
  readonly contentWidth: number;
  readonly hasProjects: boolean;
}): PortfolioLayout {
  const twoColumns = input.contentWidth >= TWO_COLUMN_MIN_WIDTH && input.hasProjects;
  const projectsWidth = twoColumns
    ? Math.min(340, Math.max(220, Math.round(input.contentWidth * 0.32)))
    : input.contentWidth;
  const mainWidth = twoColumns
    ? input.contentWidth - projectsWidth - COLUMN_GAP
    : input.contentWidth;
  const table = mainWidth >= TABLE_MIN_WIDTH;
  const burnWidth = table
    ? Math.min(160, Math.max(64, Math.round((mainWidth - TABLE_FIXED_WIDTH) * 0.38)))
    : Math.max(0, mainWidth - CARD_INSET - TARGET_LABEL_WIDTH);
  return { twoColumns, projectsWidth, table, burnWidth };
}

/** Standing priorities when every project has one; mixing them with positions would repeat numbers. */
export function projectRanks(projects: readonly PortfolioWorkstream[]): readonly number[] {
  const priorities = projects.flatMap((project) => project.priority ?? []);
  return priorities.length === projects.length
    ? priorities
    : projects.map((_project, index) => index + 1);
}

export function managerThreads(managers: readonly PortfolioManagerLink[]): readonly {
  readonly label: string;
  readonly threadId: string;
  readonly environmentId: string | null;
}[] {
  return managers.flatMap(({ label, threadId, environmentId }) =>
    threadId ? [{ label, threadId, environmentId: environmentId ?? null }] : [],
  );
}

export function formatMultiplier(value: number | null | undefined, locale: string): string | null {
  if (value === null || value === undefined) return null;
  const amount = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(value);
  return `${amount}x`;
}

// Keeps the last reading exact: the line's end dot is the current burn.
function thinSamples(samples: readonly number[]): readonly number[] {
  if (samples.length <= MAX_BURN_POINTS) return samples;
  const step = (samples.length - 1) / (MAX_BURN_POINTS - 1);
  return Array.from({ length: MAX_BURN_POINTS }, (_, index) => {
    if (index === MAX_BURN_POINTS - 1) return samples[samples.length - 1] ?? 0;
    const start = Math.floor(index * step);
    const bucket = samples.slice(start, Math.max(start + 1, Math.floor((index + 1) * step)));
    return bucket.reduce((sum, sample) => sum + sample, 0) / bucket.length;
  });
}

const round = (value: number) => Math.round(value * 100) / 100;

export interface BurnGeometry {
  readonly path: string | null;
  readonly end: { readonly x: number; readonly y: number } | null;
  readonly targetY: number;
}

/** Samples are multiples of the budget rate, so the target is always 1. */
export function burnGeometry(
  samples: readonly number[],
  width: number,
  height: number,
  inset: number,
): BurnGeometry {
  const points = thinSamples(samples);
  const top = Math.max(1.25, ...points);
  const y = (value: number) => round(inset + (1 - value / top) * (height - inset * 2));
  const x = (index: number) =>
    round(inset + (index / Math.max(1, points.length - 1)) * (width - inset * 2));
  const last = points.at(-1);
  if (last === undefined) return { path: null, end: null, targetY: y(1) };
  const end = { x: points.length === 1 ? round(width - inset) : x(points.length - 1), y: y(last) };
  if (points.length === 1) return { path: null, end, targetY: y(1) };
  // Control points share their neighbour's height, so a curve never swings past a real sample.
  const path = points
    .map((value, index) => {
      if (index === 0) return `M${x(0)} ${y(value)}`;
      const middle = round((x(index - 1) + x(index)) / 2);
      return `C${middle} ${y(points[index - 1] ?? value)} ${middle} ${y(value)} ${x(index)} ${y(value)}`;
    })
    .join("");
  return { path, end, targetY: y(1) };
}

export interface ShippedBar {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly empty: boolean;
}

export function shippedBars(
  days: readonly number[],
  width: number,
  height: number,
): readonly ShippedBar[] {
  if (days.length === 0) return [];
  const gap = 2;
  const barWidth = (width - gap * (days.length - 1)) / days.length;
  const top = Math.max(1, ...days);
  return days.map((count, index) => {
    const barHeight = count > 0 ? Math.max(3, (count / top) * height) : 1;
    return {
      x: round(index * (barWidth + gap)),
      y: round(height - barHeight),
      width: round(barWidth),
      height: round(barHeight),
      empty: count <= 0,
    };
  });
}
