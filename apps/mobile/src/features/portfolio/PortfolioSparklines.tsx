import type { QuotaPace } from "@t3tools/client-runtime/cartridges";
import Svg, { Circle, Line, Path, Rect } from "react-native-svg";

import { usePortfolioPalette } from "./portfolioPalette";
import { burnGeometry, shippedBars } from "./portfolioPresentation";

const BURN_INSET = 4;

/** Decorative: the row around it speaks the pace. */
export function QuotaBurnSparkline(props: {
  readonly samples: readonly number[];
  readonly pace: QuotaPace;
  readonly width: number;
  readonly height: number;
}) {
  const palette = usePortfolioPalette();
  const { path, end, targetY } = burnGeometry(props.samples, props.width, props.height, BURN_INSET);
  const color = palette.pace[props.pace];
  return (
    <Svg width={props.width} height={props.height}>
      <Line
        x1={0}
        x2={props.width}
        y1={targetY}
        y2={targetY}
        stroke={palette.muted}
        strokeOpacity={0.7}
        strokeWidth={1}
        strokeDasharray="4 3"
      />
      {path ? (
        <Path
          d={path}
          fill="none"
          stroke={color}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
      {end ? <Circle cx={end.x} cy={end.y} r={3.5} fill={color} /> : null}
    </Svg>
  );
}

export function ShippedBarSparkline(props: {
  readonly days: readonly number[];
  readonly width: number;
  readonly height: number;
}) {
  const palette = usePortfolioPalette();
  return (
    <Svg width={props.width} height={props.height}>
      {shippedBars(props.days, props.width, props.height).map((bar) => (
        <Rect
          key={bar.x}
          x={bar.x}
          y={bar.y}
          width={bar.width}
          height={bar.height}
          rx={1}
          fill={bar.empty ? palette.muted : palette.shipped}
        />
      ))}
    </Svg>
  );
}
