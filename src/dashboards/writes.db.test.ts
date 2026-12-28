import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";

import {
  ask,
  decodeInsight,
  panel,
  seedDashboards,
  theDashboard,
} from "../server/testing/dashboard-routes.ts";
import { DASHBOARD_WRITE_KEY } from "../server/testing/dashboards.ts";
import { onEachDatabase } from "../server/testing/databases.ts";

const decodeTiles = Schema.decodeUnknownSync(
  Schema.Struct({
    description: Schema.String,
    pinned: Schema.Boolean,
    tiles: Schema.Array(
      Schema.Struct({
        id: Schema.Finite,
        color: Schema.NullOr(Schema.String),
        layouts: Schema.Unknown,
      }),
    ),
  }),
);

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.Finite }));

const patch = (path: string, body: unknown) =>
  Effect.map(ask(path, { method: "PATCH", body }), ({ status }) => status);

const described = (length: number) => ({
  query: panel("select 1 as n"),
  description: "d".repeat(length),
});

onEachDatabase("Dashboards concurrent writes", (it) => {
  it.effect("keep every edit made to one dashboard at the same time", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const path = `dashboards/${dashboard.id}/`;
      const [first, second] = dashboard.tiles.map((tile) => tile.id);
      expect(
        yield* Effect.all(
          [
            patch(path, { description: "Weekly" }),
            patch(path, { pinned: true }),
            patch(path, { tiles: [{ id: first, color: "blue" }] }),
            patch(path, { tiles: [{ id: second, color: "green" }] }),
          ],
          { concurrency: "unbounded" },
        ),
      ).toEqual([200, 200, 200, 200]);
      const after = decodeTiles((yield* ask(path)).body);
      expect(after).toMatchObject({ description: "Weekly", pinned: true });
      const colors = new Map(after.tiles.map((tile) => [tile.id, tile.color]));
      expect([colors.get(first ?? 0), colors.get(second ?? 0)]).toEqual([
        "blue",
        "green",
      ]);
    }),
  );

  it.effect("keep every field changed on one chart at the same time", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const path = `insights/${dashboard.tiles[0]?.insight.id}/`;
      expect(
        yield* Effect.all(
          [
            patch(path, { name: "Named" }),
            patch(path, { description: "Described" }),
            patch(path, { query: panel("select 2 as n") }),
            patch(path, { dashboards: [] }),
          ],
          { concurrency: "unbounded" },
        ),
      ).toEqual([200, 200, 200, 200]);
      expect((yield* ask(path)).body).toMatchObject({
        name: "Named",
        description: "Described",
        query: panel("select 2 as n"),
        dashboards: [],
      });
    }),
  );

  it.effect("let the last save of a chart win, and touch no other chart", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const before = yield* theDashboard;
      const path = `insights/${before.tiles[0]?.insight.id}/`;
      const opened = (yield* ask(path)).body;
      expect(opened).not.toHaveProperty("revision");
      expect(yield* patch(path, { name: "One tab", description: "Kept" })).toBe(
        200,
      );
      expect(
        yield* patch(path, { name: "Other tab", revision: 0, tile_id: 1 }),
      ).toBe(200);
      expect((yield* ask(path)).body).toMatchObject({
        name: "Other tab",
        description: "Kept",
      });
      expect((yield* theDashboard).tiles.slice(1)).toEqual(
        before.tiles.slice(1),
      );
    }),
  );
});

onEachDatabase("Dashboards writes", (it) => {
  it.effect("keep the dashboard's date range, and refuse other filters", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const created = yield* ask("dashboards/", {
        method: "POST",
        body: {
          name: "Week",
          filters: { date_from: "-7d", breakdown_filter: {} },
        },
      });
      const path = `dashboards/${decodeId(created.body).id}/`;
      const saved = Effect.map(ask(path), ({ body }) => body);
      const week = { date_from: "-7d" };
      expect(yield* saved).toHaveProperty("filters", week);
      expect(yield* saved).toHaveProperty("persisted_filters", week);
      yield* patch(path, { name: "Still a week", filters: null });
      expect(yield* saved).toMatchObject({
        name: "Still a week",
        filters: week,
      });
      for (const filters of [
        { date_from: "mStart" },
        { date_to: "2026-01-01" },
        { properties: [{ key: "email", value: "a@x.test", type: "person" }] },
      ]) {
        expect(yield* patch(path, { filters })).toBe(400);
      }
      const month = { date_from: "-30d" };
      const unset = {
        date_to: null,
        properties: [],
        filterTestAccounts: false,
      };
      const filters = { ...month, ...unset };
      expect(yield* patch(path, { filters })).toBe(200);
      expect(yield* saved).toHaveProperty("filters", month);
      expect(yield* saved).toHaveProperty("persisted_filters", month);
      yield* patch(path, { filters: {} });
      expect(yield* saved).toMatchObject({
        filters: {},
        persisted_filters: null,
      });
    }),
  );

  it.effect("keep the layouts a move does not mention", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const path = `dashboards/${dashboard.id}/`;
      const id = dashboard.tiles[0]?.id;
      const sm = { x: 0, y: 7, w: 6, h: 1 };
      const xs = { x: 0, y: 2, w: 1, h: 1 };
      const placed = { sm: { ...sm, y: 3 }, xs };
      expect(yield* patch(path, { tiles: [{ id, layouts: placed }] })).toBe(
        200,
      );
      expect(yield* patch(path, { tiles: [{ id, layouts: { sm } }] })).toBe(
        200,
      );
      const { tiles } = decodeTiles((yield* ask(path)).body);
      expect(tiles.find((tile) => tile.id === id)?.layouts).toEqual({ sm, xs });
    }),
  );

  it.effect("save a phone layout alone, for a tile with a desktop layout", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const path = `dashboards/${dashboard.id}/`;
      const id = dashboard.tiles[0]?.id;
      const sm = { x: 3, y: 7, w: 6, h: 2 };
      const xs = { x: 0, y: 2, w: 1, h: 1 };
      const before = { sm, xs: { x: 0, y: 5, w: 1, h: 3 } };
      yield* patch(path, { tiles: [{ id, layouts: before }] });
      expect(yield* patch(path, { tiles: [{ id, layouts: { xs } }] })).toBe(
        200,
      );
      const { tiles } = decodeTiles((yield* ask(path)).body);
      expect(tiles.find((tile) => tile.id === id)?.layouts).toEqual({ sm, xs });
      yield* ask("insights/", {
        method: "POST",
        body: { query: panel("select 1 as n"), dashboards: [dashboard.id] },
      });
      const unplaced = (yield* theDashboard).tiles.find(
        (tile) => !dashboard.tiles.some((old) => old.id === tile.id),
      );
      expect(
        yield* ask(path, {
          method: "PATCH",
          body: { tiles: [{ id: unplaced?.id, layouts: { xs } }] },
        }),
      ).toMatchObject({
        status: 400,
        body: {
          detail: "This field is required.",
          attr: "layouts__sm",
        },
      });
    }),
  );

  it.effect("take an insight description of up to 400 characters", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const path = `insights/${(yield* theDashboard).tiles[0]?.insight.id}/`;
      for (const [to, method, done] of [
        ["insights/", "POST", 201],
        [path, "PATCH", 200],
      ] as const) {
        const send = (length: number) =>
          ask(to, { method, body: described(length) });
        expect((yield* send(400)).status).toBe(done);
        const { status, body } = yield* send(401);
        expect(status).toBe(400);
        expect(JSON.stringify(body)).toContain("description");
      }
    }),
  );

  it.effect("change nothing when one of several dashboards is unknown", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const path = `insights/${dashboard.tiles[0]?.insight.id}/`;
      const before = (yield* ask(path)).body;
      const refused = {
        status: 400,
        body: { detail: "Dashboard not found: 999", attr: "dashboards" },
      };
      const body = {
        query: panel("select 1 as n"),
        dashboards: [dashboard.id, 999],
      };
      expect(yield* ask(path, { method: "PATCH", body })).toMatchObject(
        refused,
      );
      expect((yield* ask(path)).body).toEqual(before);
      expect(yield* ask("insights/", { method: "POST", body })).toMatchObject(
        refused,
      );
      expect((yield* ask("insights/")).body).toMatchObject({ count: 3 });
    }),
  );

  it.effect("place an insight on several dashboards and take it off one", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const first = (yield* theDashboard).id;
      const { id: second } = decodeId(
        (yield* ask("dashboards/", { method: "POST", body: { name: "More" } }))
          .body,
      );
      const placed = decodeInsight(
        (yield* ask("insights/", {
          method: "POST",
          body: {
            query: panel("select 1 as n"),
            dashboards: [second, first, second],
          },
        })).body,
      );
      expect(placed.dashboards).toEqual([first, second]);
      const moved = yield* ask(`insights/${placed.short_id}/`, {
        method: "PATCH",
        body: { dashboards: [second] },
      });
      expect(decodeInsight(moved.body).dashboards).toEqual([second]);
      expect((yield* theDashboard).tiles).toHaveLength(3);
    }),
  );

  it.effect("delete the insights only this dashboard shows, when asked", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const [only, shared] = (yield* theDashboard).tiles;
      const path = `dashboards/${(yield* theDashboard).id}/`;
      const other = decodeId(
        (yield* ask("dashboards/", { method: "POST", body: { name: "More" } }))
          .body,
      );
      yield* patch(`insights/${shared?.insight.id}/`, {
        dashboards: [(yield* theDashboard).id, other.id],
      });
      const statuses = Effect.forEach([only, shared], (tile) =>
        Effect.map(
          ask(`insights/${tile?.insight.id}/`),
          ({ status }) => status,
        ),
      );
      const both = { deleted: true, delete_insights: true };
      expect(
        yield* ask(path, {
          method: "PATCH",
          key: DASHBOARD_WRITE_KEY,
          body: both,
        }),
      ).toMatchObject({ status: 403 });
      expect(yield* patch(path, { deleted: true })).toBe(200);
      expect(yield* statuses).toEqual([200, 200]);
      expect(yield* patch(path, { deleted: false })).toBe(200);
      expect(yield* patch(path, both)).toBe(200);
      expect((yield* ask(path)).status).toBe(404);
      expect(yield* statuses).toEqual([404, 200]);
      expect(yield* patch(path, { deleted: false })).toBe(200);
      expect(yield* statuses).toEqual([200, 200]);
      expect((yield* theDashboard).tiles).toHaveLength(3);
    }),
  );
});

onEachDatabase("A project's own dashboards", (it) => {
  it.effect("are dashboards it has, until they're deleted", () =>
    Effect.gen(function* () {
      yield* seedDashboards;
      const { id } = yield* theDashboard;
      const elsewhere = decodeId(
        (yield* ask("dashboards/", {
          method: "POST",
          project: 2,
          body: { name: "Elsewhere" },
        })).body,
      );
      const chosen = { primary_dashboard: id, home_tab_dashboard: id };
      expect(yield* ask("", { method: "PATCH", body: chosen })).toMatchObject({
        status: 200,
        body: chosen,
      });
      for (const name of Object.keys(chosen)) {
        expect(
          yield* ask("", { method: "PATCH", body: { [name]: elsewhere.id } }),
        ).toMatchObject({
          status: 400,
          body: { code: "does_not_exist", attr: name },
        });
      }
      expect((yield* ask("")).body).toMatchObject(chosen);
      yield* patch(`dashboards/${id}/`, { deleted: true });
      expect((yield* ask("")).body).toMatchObject({
        primary_dashboard: null,
        home_tab_dashboard: null,
      });
    }),
  );
});
