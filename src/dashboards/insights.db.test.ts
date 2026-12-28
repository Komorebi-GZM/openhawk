import { assert, expect } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";

import { drawable, trendsInsight } from "../server/api/insight-query.ts";
import {
  ask,
  decodeInsight,
  panel,
  seedDashboards,
  theDashboard,
} from "../server/testing/dashboard-routes.ts";
import {
  DASHBOARD_WRITE_KEY,
  INSIGHT_WRITE_KEY,
  OWNER_KEY,
} from "../server/testing/dashboards.ts";
import { onEachDatabase } from "../server/testing/databases.ts";

const SERIES = [{ kind: "EventsNode", event: "$pageview" }];
const SQL = { kind: "HogQLQuery", query: "select 1 as n" };
const TRENDS = trendsInsight("ActionsLineGraph", 30).source;
const FUNNEL = { kind: "FunnelsQuery", series: SERIES };
const OVERVIEW = { kind: "WebOverviewQuery", properties: [] };

const decodeQuery = Schema.decodeUnknownSync(
  Schema.Struct({ query: Schema.Unknown }),
);

const patched = (path: string, body: object) =>
  Effect.map(ask(path, { method: "PATCH", body }), ({ status }) => {
    expect(status).toBe(200);
  });

const save = (query: object) =>
  ask("insights/", { method: "POST", body: { query } });

onEachDatabase("Dashboards insights", (it) => {
  it.effect.each([
    [SQL, { kind: "DataVisualizationNode", source: SQL }, true],
    [TRENDS, { kind: "InsightVizNode", source: TRENDS }, true],
    [FUNNEL, { kind: "InsightVizNode", source: FUNNEL }, false],
    [OVERVIEW, OVERVIEW, false],
  ] as const)(
    "saves a bare query inside the node that draws it: %j",
    ([query, saved, drawn]) =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        const dashboard = yield* theDashboard;
        const created = yield* ask("insights/", {
          method: "POST",
          body: { name: "Bare", query, dashboards: [dashboard.id] },
        });
        expect(created.body).toHaveProperty("query", saved);
        expect(Option.isSome(drawable(saved))).toBe(drawn);
        const path = `insights/${decodeInsight(created.body).id}/`;
        for (const sent of [panel("select 1"), query, saved]) {
          yield* ask(path, { method: "PATCH", body: { query: sent } });
        }
        expect((yield* ask(path)).body).toHaveProperty("query", saved);
        expect((yield* theDashboard).tiles.at(-1)?.insight.query).toEqual(
          saved,
        );
      }),
  );

  it.effect("saves no query that's too large to be saved again", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const sized = (bytes: number) => {
        const query = { ...SQL, query: "select 1 /**/" };
        const padding = bytes - JSON.stringify(query).length;
        return { ...query, query: `select 1 /*${"a".repeat(padding)}*/` };
      };
      expect(yield* save(sized(65_536))).toMatchObject({
        status: 400,
        body: { detail: "query must be at most 65536 bytes." },
      });
      const node = JSON.stringify({
        kind: "DataVisualizationNode",
        source: SQL,
      });
      const around = node.length - JSON.stringify(SQL).length;
      const saved = yield* save(sized(65_536 - around));
      expect(saved.status).toBe(201);
      const { query } = decodeQuery(saved.body);
      yield* patched(`insights/${decodeInsight(saved.body).id}/`, { query });
    }),
  );

  it.effect("answers null for no name and no description", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const none = { name: null, description: null };
      const query = panel("select 1 as n");
      for (const body of [{}, none, { name: "", description: "" }]) {
        expect(
          yield* ask("insights/", { method: "POST", body: { ...body, query } }),
        ).toMatchObject({ status: 201, body: none });
      }
      const named = { name: "Named", description: "Kept" };
      const created = yield* ask("insights/", {
        method: "POST",
        body: { ...named, query, dashboards: [dashboard.id] },
      });
      const { id, short_id } = decodeInsight(created.body);
      const path = `insights/${id}/`;
      expect(
        (yield* ask(path, { method: "PATCH", body: { query } })).body,
      ).toMatchObject(named);
      expect(yield* ask(path, { method: "PATCH", body: none })).toMatchObject({
        status: 200,
        body: none,
      });
      expect((yield* ask(path)).body).toMatchObject(none);
      expect((yield* ask(`insights/?short_id=${short_id}`)).body).toMatchObject(
        { results: [none] },
      );
      expect((yield* ask(`dashboards/${dashboard.id}/`)).body).toHaveProperty(
        "tiles.3.insight",
        expect.objectContaining(none),
      );
    }),
  );

  it.effect(
    "saves any PostHog query as sent, and refuses a layout off the grid",
    () =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        for (const query of [
          {
            kind: "InsightVizNode",
            source: { kind: "FunnelsQuery", series: [{ event: "$pageview" }] },
          },
          {
            kind: "DataVisualizationNode",
            source: { kind: "HawkQLQuery", query: "select 1", version: 2 },
            display: "WorldMap",
            chartSettings: { showTotalRow: true },
          },
        ]) {
          expect(
            yield* ask("insights/", { method: "POST", body: { query } }),
          ).toMatchObject({ status: 201, body: { query } });
        }
        const dashboard = yield* theDashboard;
        expect(
          (yield* ask(`dashboards/${dashboard.id}/`, {
            method: "PATCH",
            body: {
              tiles: [
                {
                  id: dashboard.tiles.at(0)?.id,
                  layouts: { sm: { x: 0, y: 3_000_000_000, w: 6, h: 1 } },
                },
              ],
            },
          })).status,
        ).toBe(400);
        expect((yield* ask(`dashboards/${dashboard.id}/`)).status).toBe(200);
      }),
  );

  it.effect("refuses to save an insight without a query, or to erase one", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const before = yield* ask("insights/");
      const id = (yield* theDashboard).tiles[0]?.insight.id;
      for (const body of [
        { name: "No query" },
        { name: "No query", query: null },
        { name: "No query", query: {} },
      ]) {
        expect(yield* ask("insights/", { method: "POST", body })).toMatchObject(
          {
            status: 400,
            body: {
              detail: "Creating an insight needs a query.",
              attr: "query",
            },
          },
        );
      }
      for (const query of [null, {}]) {
        for (const method of ["PATCH", "PUT"] as const) {
          expect(
            yield* ask(`insights/${id}/`, {
              method,
              body: { name: "No query", query },
            }),
          ).toMatchObject({
            status: 400,
            body: {
              detail:
                "An insight needs a query. To keep the stored one, leave query out of the request.",
              attr: "query",
            },
          });
        }
      }
      expect(yield* ask("insights/")).toEqual(before);
    }),
  );

  it.effect(
    "lets an insight:write key place, edit and delete panels, as PostHog does",
    () =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        const dashboard = yield* theDashboard;
        const selectOne = panel("select 1 as n");
        const placed = yield* ask("insights/", {
          key: INSIGHT_WRITE_KEY,
          method: "POST",
          body: { query: selectOne, dashboards: [dashboard.id] },
        });
        expect(placed.status).toBe(201);
        const { id } = decodeInsight(placed.body);
        expect((yield* theDashboard).tiles).toHaveLength(4);
        const seeded = dashboard.tiles.at(0)?.insight.id;
        for (const body of [
          { query: selectOne },
          { name: "Events by day" },
          { dashboards: [] },
          { dashboards: [dashboard.id] },
        ]) {
          expect(
            (yield* ask(`insights/${seeded}/`, {
              key: INSIGHT_WRITE_KEY,
              method: "PATCH",
              body,
            })).status,
          ).toBe(200);
        }
        expect(
          (yield* ask(`insights/${id}/`, {
            key: INSIGHT_WRITE_KEY,
            method: "PATCH",
            body: { deleted: true },
          })).status,
        ).toBe(200);
        expect(
          (yield* ask("insights/", {
            key: DASHBOARD_WRITE_KEY,
            method: "POST",
            body: { query: selectOne },
          })).status,
        ).toBe(403);
        expect(
          (yield* ask("insights/", {
            key: INSIGHT_WRITE_KEY,
            method: "POST",
            body: { query: selectOne, dashboards: [999] },
          })).body,
        ).toMatchObject({
          detail: "Dashboard not found: 999",
          attr: "dashboards",
        });
        expect(
          (yield* ask("insights/", {
            method: "POST",
            body: { query: selectOne, dashboards: [1.5] },
          })).status,
        ).toBe(400);
        const onBoard = yield* ask(`insights/?dashboards=[${dashboard.id}]`);
        expect(onBoard.body).toMatchObject({ count: 3 });
        expect((yield* ask("insights/")).body).toMatchObject({ count: 3 });
      }),
  );

  it.effect(
    "takes a deleted insight off its dashboards until it is restored",
    () =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        const dashboard = yield* theDashboard;
        expect(dashboard.tiles).toHaveLength(3);
        const firstInsight = dashboard.tiles.at(0)?.insight.id;
        const secondTile = dashboard.tiles.at(1)?.id;
        const gone = yield* ask(`insights/${firstInsight}/`, {
          key: OWNER_KEY,
          method: "PATCH",
          body: { deleted: true },
        });
        expect(gone.status).toBe(200);
        expect(gone.body).toMatchObject({ deleted: true, dashboards: [] });
        expect((yield* theDashboard).tiles).toHaveLength(2);
        expect(
          (yield* ask(`dashboards/${dashboard.id}/`, {
            key: OWNER_KEY,
            method: "PATCH",
            body: { tiles: [{ id: secondTile, deleted: true }] },
          })).status,
        ).toBe(200);
        expect(
          (yield* ask(`dashboards/${dashboard.id}/`, {
            key: DASHBOARD_WRITE_KEY,
            method: "PATCH",
            body: {
              tiles: [
                { id: secondTile, deleted: true },
                { id: secondTile, deleted: false },
              ],
            },
          })).status,
        ).toBe(400);
        expect((yield* theDashboard).tiles).toHaveLength(1);
        expect(
          (yield* ask(`insights/${firstInsight}/`, {
            key: OWNER_KEY,
            method: "PATCH",
            body: { deleted: false },
          })).status,
        ).toBe(200);
        expect((yield* theDashboard).tiles[0]?.insight.id).toBe(firstInsight);
        expect(
          (yield* ask(`insights/?dashboards=[${dashboard.id},999]`)).body,
        ).toMatchObject({ count: 0 });
        expect((yield* ask("insights/?dashboards=[]")).body).toMatchObject({
          count: 3,
        });
        expect((yield* ask("insights/?dashboards=[1")).status).toBe(400);
        const unplaced = decodeInsight(
          (yield* ask("insights/", {
            key: OWNER_KEY,
            method: "POST",
            body: { query: panel("select 1 as n"), name: "Unplaced" },
          })).body,
        );
        const dropped = yield* ask(`insights/${unplaced.id}/`, {
          key: OWNER_KEY,
          method: "PATCH",
          body: { deleted: true, dashboards: [dashboard.id] },
        });
        expect(dropped.body).toMatchObject({ deleted: true, dashboards: [] });
        expect((yield* theDashboard).tiles).toHaveLength(2);
      }),
  );
});

onEachDatabase("Dashboards insights restored", (it) => {
  it.effect("restores an insight only on the dashboards it was still on", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const board = `dashboards/${dashboard.id}/`;
      const restoredAfter = (
        tile: (typeof dashboard.tiles)[number],
        before: object | null,
        whileDeleted: object | null,
      ) =>
        Effect.gen(function* () {
          const insight = `insights/${tile.insight.id}/`;
          if (before !== null) {
            yield* patched(board, { tiles: [{ id: tile.id, ...before }] });
          }
          yield* patched(insight, { deleted: true });
          if (whileDeleted !== null) {
            yield* patched(board, {
              tiles: [{ id: tile.id, ...whileDeleted }],
            });
          }
          yield* patched(insight, { deleted: false });
          return decodeInsight((yield* ask(insight)).body).dashboards;
        });
      const [first, second, third] = dashboard.tiles;
      assert.isDefined(first);
      assert.isDefined(second);
      assert.isDefined(third);
      const removed = { deleted: true };
      expect(yield* restoredAfter(first, removed, null)).toEqual([]);
      expect(yield* restoredAfter(second, null, removed)).toEqual([]);
      expect(yield* restoredAfter(third, null, { color: "blue" })).toEqual([
        dashboard.id,
      ]);
      const insight = `insights/${third.insight.id}/`;
      yield* patched(insight, removed);
      yield* patched(insight, { deleted: false, dashboards: [] });
      expect(yield* restoredAfter(third, null, null)).toEqual([]);
    }),
  );

  it.effect("restores a plain SQL insight without a name in its new form", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const created = yield* ask("insights/", {
        method: "POST",
        body: { name: "Named", query: OVERVIEW, dashboards: [dashboard.id] },
      });
      const path = `insights/${decodeInsight(created.body).id}/`;
      const form = {
        name: null,
        description: null,
        query: { kind: "DataVisualizationNode", source: SQL },
      };
      yield* patched(path, { deleted: true });
      expect(
        yield* ask(path, {
          method: "PATCH",
          body: { deleted: false, name: null, query: SQL },
        }),
      ).toMatchObject({
        status: 200,
        body: { ...form, deleted: false, dashboards: [dashboard.id] },
      });
      expect((yield* ask(`dashboards/${dashboard.id}/`)).body).toHaveProperty(
        "tiles.3.insight",
        expect.objectContaining(form),
      );
    }),
  );
});
