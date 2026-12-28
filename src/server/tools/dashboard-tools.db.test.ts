import { beforeAll, expect, layer } from "@effect/vitest";
import { listTools } from "@every-app/sdk/testing";
import { Effect, Layer, Option, Schema } from "effect";

import { DEFAULT_INSIGHTS, drawable } from "../api/insight-query.ts";
import { adminLayer, SEED_TIMEOUT_MS } from "../testing/admin-database.ts";
import { testApp } from "../testing/app.ts";
import { ask } from "../testing/dashboards.ts";
import {
  answer,
  answerText,
  refusal,
  seedTools,
  sinkLayer,
  worker,
} from "../testing/tools.ts";

beforeAll(() => seedTools, SEED_TIMEOUT_MS);

const decodeDashboard = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Finite,
    tiles: Schema.Array(Schema.Struct({ id: Schema.Finite })),
  }),
);

const decodeQueries = Schema.decodeUnknownSync(
  Schema.Struct({
    tiles: Schema.Array(
      Schema.Struct({
        insight: Schema.Struct({ name: Schema.String, query: Schema.Unknown }),
      }),
    ),
  }),
);

const decodeInsight = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.Finite, short_id: Schema.String }),
);

const decodeChart = Schema.decodeUnknownSync(
  Schema.Struct({
    query: Schema.Struct({
      source: Schema.Struct({ query: Schema.String }),
      chartSettings: Schema.Struct({
        xAxis: Schema.Struct({ column: Schema.String }),
        yAxis: Schema.Array(Schema.Struct({ column: Schema.String })),
        seriesBreakdownColumn: Schema.String,
      }),
    }),
  }),
);

const decodeExample = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      query: Schema.Struct({
        kind: Schema.String,
        source: Schema.Struct({
          kind: Schema.String,
          query: Schema.String,
          filters: Schema.Unknown,
        }),
        display: Schema.String,
        chartSettings: Schema.Unknown,
      }),
    }),
  ),
);

layer(Layer.merge(adminLayer, sinkLayer), { excludeTestServices: true })(
  "OpenHawk's dashboard and insight tools",
  (it) => {
    it.effect("keep a chart's columns that have no alias", () =>
      Effect.gen(function* test() {
        const columns = [
          "toDate(timestamp)",
          "if(greater(count(), 1), 'a,b', 'c.d')",
          "count()",
        ];
        const [day, breakdown, value] = columns;
        const { id } = decodeInsight(
          yield* answer("insight_create", {
            project_id: 1,
            query: {
              kind: "DataVisualizationNode",
              source: {
                kind: "HogQLQuery",
                query:
                  "select toDate(timestamp), case when count() > 1 then 'a,b' else 'c.d' end, count() from events group by toDate(timestamp)",
              },
              display: "ActionsBar",
              chartSettings: {
                xAxis: { column: day },
                yAxis: [{ column: value }],
                seriesBreakdownColumn: breakdown,
              },
            },
          }),
        );
        const { query } = decodeChart(
          yield* answer("insight_get", { project_id: 1, id }),
        );
        const text = yield* answerText("execute_sql", {
          project_id: 1,
          query: query.source.query,
        });
        const [header = ""] = text.split("\n");
        expect(JSON.parse(header)).toEqual([
          query.chartSettings.xAxis.column,
          query.chartSettings.seriesBreakdownColumn,
          query.chartSettings.yAxis[0]?.column,
        ]);
      }),
    );

    it.effect("build a dashboard from insight_create's own example", () =>
      Effect.gen(function* test() {
        const catalog = yield* Effect.promise(() => listTools(worker));
        const described =
          catalog.tools.find(({ name }) => name === "insight_create")
            ?.description ?? "";
        const example = decodeExample(
          /```json\n(?<json>.*?)\n```/su.exec(described)?.groups?.["json"],
        );
        const { query, filters } = example.query.source;
        expect(drawable(example.query)).toMatchObject({ _tag: "Some" });
        expect(
          yield* answerText("execute_sql", { project_id: 1, query, filters }),
        ).toMatch(/^\["day","events"\]\n\["\d{4}-\d{2}-\d{2}",1\]$/u);

        const { id } = decodeDashboard(
          yield* answer("dashboard_create", { project_id: 1, name: null }),
        );
        const insight = decodeInsight(
          yield* answer("insight_create", {
            project_id: 1,
            ...example,
            dashboards: [id],
          }),
        );
        const plain = yield* answer("dashboard_get", { project_id: 1, id });
        expect(plain).toMatchObject({
          name: "",
          tiles: [{ insight: { short_id: insight.short_id } }],
        });
        expect(plain).not.toHaveProperty("tiles.0.insight.query");
        expect(
          yield* answer("dashboard_get", {
            project_id: 1,
            id,
            expand: ["tiles.*.insight.query"],
          }),
        ).toMatchObject({ tiles: [{ insight: { query: example.query } }] });

        const layouts = { sm: { x: 0, y: 0, w: 12, h: 4 } };
        yield* answer("dashboard_update", {
          project_id: 1,
          id,
          name: "Renamed",
          tiles: [{ id: decodeDashboard(plain).tiles[0]?.id, layouts }],
        });
        expect(
          yield* answer("dashboard_get", { project_id: 1, id }),
        ).toMatchObject({ name: "Renamed", tiles: [{ layouts }] });
        expect(
          yield* answer("insights_list", {
            project_id: 1,
            dashboards: JSON.stringify([id]),
          }),
        ).toMatchObject({ count: 1, results: [{ id: insight.id }] });
        const other = decodeDashboard(
          yield* answer("dashboard_create", { project_id: 1, name: "Other" }),
        );
        const onBoth = answer("insights_list", {
          project_id: 1,
          dashboards: JSON.stringify([id, other.id]),
        });
        expect(yield* onBoth).toMatchObject({ count: 0 });
        yield* answer("insight_update", {
          project_id: 1,
          id: insight.id,
          dashboards: [id, other.id],
        });
        expect(yield* onBoth).toMatchObject({ count: 1 });
        expect(yield* refusal("dashboard_get", { project_id: 2, id })).toBe(
          "Dashboard not found.",
        );

        yield* answer("insight_delete", {
          project_id: 1,
          id: insight.short_id,
        });
        expect(
          yield* answer("dashboard_get", { project_id: 1, id }),
        ).toMatchObject({ tiles: [] });
        yield* answer("dashboard_delete", { project_id: 1, id });
        expect(yield* refusal("dashboard_get", { project_id: 1, id })).toBe(
          "Dashboard not found.",
        );
      }),
    );

    it.effect("read a restored plain SQL insight without a name", () =>
      Effect.gen(function* () {
        const source = { kind: "HogQLQuery", query: "select 1 as n" };
        const query = { kind: "DataVisualizationNode", source };
        const board = decodeDashboard(
          yield* answer("dashboard_create", { project_id: 1, name: "Board" }),
        );
        const { id } = decodeInsight(
          yield* answer("insight_create", {
            project_id: 1,
            query: source,
            dashboards: [board.id],
          }),
        );
        yield* answer("insight_delete", { project_id: 1, id });
        expect(
          yield* ask(`insights/${id}/`, {
            method: "PATCH",
            body: { deleted: false },
          }).pipe(Effect.provide(testApp)),
        ).toMatchObject({ status: 200 });
        expect(
          yield* answer("insight_get", { project_id: 1, id }),
        ).toMatchObject({
          name: null,
          description: null,
          query,
          dashboards: [board.id],
        });
        const shown = yield* answer("dashboard_get", {
          project_id: 1,
          id: board.id,
          expand: ["tiles.*.insight.query"],
        });
        expect(shown).toMatchObject({ tiles: [{ insight: { id, query } }] });
        expect(shown).not.toHaveProperty("tiles.0.insight.name");
      }),
    );

    it.effect("give back every built-in chart so that it can be saved", () =>
      Effect.gen(function* () {
        const { id } = decodeDashboard(
          yield* answer("dashboard_create", { project_id: 1, name: "Copies" }),
        );
        for (const { name, query } of DEFAULT_INSIGHTS) {
          yield* answer("insight_create", {
            project_id: 1,
            name,
            query,
            dashboards: [id],
          });
        }
        const { tiles } = decodeQueries(
          yield* answer("dashboard_get", {
            project_id: 1,
            id,
            expand: ["tiles.*.insight.query"],
          }),
        );
        expect(
          tiles.map(({ insight }) => [
            insight.name,
            Option.getOrNull(drawable(insight.query)),
          ]),
        ).toEqual(DEFAULT_INSIGHTS.map(({ name, query }) => [name, query]));
      }),
    );
  },
);
