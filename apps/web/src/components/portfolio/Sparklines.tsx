import type { QuotaPace } from "@t3tools/client-runtime/cartridges";
import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

const BURN_WIDTH = 132;
const BURN_HEIGHT = 32;
const BURN_INSET = 4;

const BURN_TONE: Record<QuotaPace, string> = {
  safe: "text-success",
  tight: "text-warning",
  burning: "text-error",
};

const formatPace = (value: number) => `${value.toFixed(1)}x`;

/** Six hours of burn against the dashed 1.0x line that lasts exactly until the reset. */
export function BurnSparkline(props: {
  readonly samples: ReadonlyArray<number>;
  readonly pace: QuotaPace;
}) {
  const gt = useGT();
  const { samples, pace } = props;
  const latest = samples.at(-1);
  if (latest === undefined) return <span className="text-muted-foreground">–</span>;
  const peak = Math.max(...samples);
  const ceiling = Math.max(peak, 1) * 1.1;
  const x = (index: number) =>
    samples.length === 1
      ? BURN_WIDTH - BURN_INSET
      : BURN_INSET + (index / (samples.length - 1)) * (BURN_WIDTH - 2 * BURN_INSET);
  const y = (value: number) =>
    BURN_HEIGHT - BURN_INSET - (Math.max(0, value) / ceiling) * (BURN_HEIGHT - 2 * BURN_INSET);
  const label = gt`Burn over 6 hours: now ${{ latest: formatPace(latest) }}, peak ${{ peak: formatPace(peak) }}. The dashed line is 1.0x.`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span role="img" aria-label={label} className={cn("inline-flex", BURN_TONE[pace])} />}
    >
      <svg aria-hidden width={BURN_WIDTH} height={BURN_HEIGHT} className="overflow-visible">
        <line
          x1={0}
          x2={BURN_WIDTH}
          y1={y(1)}
          y2={y(1)}
          strokeDasharray="3 3"
          className="stroke-muted-foreground/60"
        />
        <polyline
          points={samples.map((value, index) => `${x(index)},${y(value)}`).join(" ")}
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle
          cx={x(samples.length - 1)}
          cy={y(latest)}
          r={4}
          fill="currentColor"
          strokeWidth={2}
          className="stroke-background"
        />
      </svg>
    </SharedTooltipTrigger>
  );
}

const BAR_WIDTH = 8;
const BAR_GAP = 2;
const BARS_HEIGHT = 24;

export function ShippedSparkline({ days }: { readonly days: ReadonlyArray<number> }) {
  const gt = useGT();
  if (days.length === 0) return null;
  const ceiling = Math.max(...days, 1);
  const label = gt`Shipped per day, oldest first: ${{ days: days.join(", ") }}`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span role="img" aria-label={label} className="inline-flex text-success" />}
    >
      <svg aria-hidden width={days.length * (BAR_WIDTH + BAR_GAP) - BAR_GAP} height={BARS_HEIGHT}>
        {days.map((value, index) => {
          const height = value > 0 ? Math.max(3, (value / ceiling) * BARS_HEIGHT) : 1;
          return (
            <rect
              // oxlint-disable-next-line react/no-array-index-key -- a day has no id, and its position is what it means
              key={index}
              x={index * (BAR_WIDTH + BAR_GAP)}
              y={BARS_HEIGHT - height}
              width={BAR_WIDTH}
              height={height}
              rx={value > 0 ? 1.5 : 0}
              className={value > 0 ? "fill-current" : "fill-muted-foreground/40"}
            />
          );
        })}
      </svg>
    </SharedTooltipTrigger>
  );
}
