import {
  Area,
  AreaRevealShape,
  Bar,
  Curve,
  LabelList,
  Line,
  linearGradient,
  Rectangle,
} from "recharts";
import type {
  AreaRevealShapeProps,
  BarShapeProps,
  CurveProps,
  DotItemDotProps,
  LineDrawShapeProps,
} from "recharts";

import type { Drawn, Series } from "./chart-series.ts";
import { CATEGORY } from "./chart-series.ts";
import { formatNumber } from "./format.ts";

export const isOpen = (category: unknown, today: string | undefined): boolean =>
  typeof category === "string" &&
  category.length >= "2026-12".length &&
  today?.startsWith(category) === true;

const FADE = linearGradient({
  stops: [
    { offset: 0, opacity: 0.28 },
    { offset: 1, opacity: 0 },
  ],
});

const Stroke = ({
  id,
  open,
  points,
  type,
  stroke,
  strokeWidth,
}: Pick<CurveProps, "points" | "type" | "stroke" | "strokeWidth"> & {
  readonly id: string;
  readonly open: "start" | "end" | undefined;
}) => {
  const line = {
    fill: "none",
    ...(points === undefined ? {} : { points }),
    ...(type === undefined ? {} : { type }),
    ...(stroke === undefined ? {} : { stroke }),
    ...(strokeWidth === undefined ? {} : { strokeWidth }),
  };
  const split = points?.at(open === "start" ? 1 : -2)?.x;
  if (open === undefined || split === undefined || split === null) {
    return <Curve {...line} className="recharts-line-curve" />;
  }
  const [before, after] =
    open === "start" ? ["open", "done"] : ["done", "open"];
  return (
    <>
      <clipPath id={`${id}-${before}`}>
        <rect width={split} height="100%" />
      </clipPath>
      <clipPath id={`${id}-${after}`}>
        <rect x={split} width="100%" height="100%" />
      </clipPath>
      <Curve
        {...line}
        className="recharts-line-curve"
        clipPath={`url(#${id}-done)`}
      />
      <Curve
        {...line}
        strokeDasharray="3 3"
        clipPath={`url(#${id}-open)`}
        data-testid="so-far"
      />
    </>
  );
};

const isPlaced = (point: DotItemDotProps["points"][number] | undefined) =>
  Number.isFinite(point?.y);

export const mark = (
  { key, type, axis, formatting }: Series,
  { named, series, points }: Drawn,
  {
    id,
    stacked,
    values,
    today,
  }: {
    readonly id: string;
    readonly stacked: boolean;
    readonly values: boolean;
    readonly today: string | undefined;
  },
) => {
  const color = `var(--color-${key})`;
  const side = named && type === "bar" ? {} : { yAxisId: axis };
  const labels = values ? (
    <LabelList
      dataKey={key}
      position="top"
      formatter={(value) =>
        typeof value === "number"
          ? formatNumber(value, formatting, navigator.languages)
          : value
      }
    />
  ) : null;
  const common = { dataKey: key, isAnimationActive: false, ...side };
  if (type === "bar") {
    return (
      <Bar
        key={key}
        {...common}
        fill={color}
        radius={stacked ? 0 : 4}
        shape={(bar: BarShapeProps) => (
          <Rectangle
            {...bar}
            {...(isOpen(points[bar.originalDataIndex]?.[CATEGORY], today)
              ? { fillOpacity: 0.4, stroke: color }
              : {})}
          />
        )}
        {...(stacked ? { stackId: "stack" } : {})}
      >
        {labels}
      </Bar>
    );
  }
  const startsToday = points.length > 1 && isOpen(points[0]?.[CATEGORY], today);
  const endsToday = isOpen(points.at(-1)?.[CATEGORY], today);
  const end = endsToday ? "end" : undefined;
  const hasValue = (point: Drawn["points"][number]) =>
    typeof point[key] === "number";
  const newest = startsToday
    ? points.findIndex((point) => hasValue(point))
    : points.findLastIndex((point) => hasValue(point));
  const stroke = {
    id: `${id}-${key}`,
    open: startsToday ? "start" : end,
  } as const;
  const line = {
    ...common,
    type: "monotone",
    stroke: color,
    strokeWidth: 2,
    dot: ({ index, cx, cy, points: placed }: DotItemDotProps) =>
      isPlaced(placed[index]) &&
      (index === newest ||
        !(isPlaced(placed[index - 1]) || isPlaced(placed[index + 1]))) ? (
        <circle
          key={index}
          className="recharts-line-dot"
          cx={cx}
          cy={cy}
          r={4}
          fill={color}
          stroke="var(--oh-behind)"
          strokeWidth={2}
        />
      ) : null,
  } as const;
  return type === "area" ? (
    <Area
      key={key}
      {...line}
      {...(series.length === 1
        ? { fill: { color, definition: FADE }, fillOpacity: 1 }
        : { fill: color, fillOpacity: 0.2 })}
      shape={(area: AreaRevealShapeProps) => (
        <>
          <AreaRevealShape {...area} stroke="none" />
          <Stroke {...area} {...stroke} />
        </>
      )}
    >
      {labels}
    </Area>
  ) : (
    <Line
      key={key}
      {...line}
      shape={(curve: LineDrawShapeProps) => <Stroke {...curve} {...stroke} />}
    >
      {labels}
    </Line>
  );
};
