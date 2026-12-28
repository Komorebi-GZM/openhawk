import type { Example } from "./templates.ts";

const WIDTH = 200;
const HEIGHT = 56;

const Shape = ({ shape, values }: Example) => {
  if (shape === "line") {
    const points = values.map(
      (value, at) =>
        `${(at * WIDTH) / (values.length - 1)},${HEIGHT - (value * HEIGHT) / 100}`,
    );
    return (
      <>
        <polygon
          points={`0,${HEIGHT} ${points.join(" ")} ${WIDTH},${HEIGHT}`}
          fill="var(--o-bar)"
          opacity={0.12}
        />
        <polyline
          points={points.join(" ")}
          fill="none"
          stroke="var(--o-bar)"
          strokeWidth={2}
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </>
    );
  }
  const step = HEIGHT / values.length;
  return values.map((value, at) => (
    <g key={value}>
      <rect
        y={at * step + 3}
        width={(value * WIDTH) / 100}
        height={step - 6}
        rx={2}
        fill={shape === "bars" ? "var(--o-bar)" : "var(--o-ink-4)"}
      />
      {shape === "list" ? (
        <rect
          x={WIDTH - 24}
          y={at * step + 3}
          width={24}
          height={step - 6}
          rx={2}
          fill="var(--o-bar)"
        />
      ) : null}
    </g>
  ));
};

export const ExampleChart = ({ example }: { readonly example: Example }) =>
  example.shape === "number" ? (
    <span
      aria-hidden
      className="flex h-14 items-center text-3xl font-semibold text-(--o-bar)"
    >
      123
    </span>
  ) : (
    <svg
      aria-hidden
      className="h-14 w-full"
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
    >
      <Shape {...example} />
    </svg>
  );
