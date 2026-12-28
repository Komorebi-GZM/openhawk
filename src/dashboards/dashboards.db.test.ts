import { expect } from "@effect/vitest";
import { Effect } from "effect";

import {
  ask,
  decodeDashboard,
  decodeInsight,
  panel,
  seedDashboards,
  theDashboard,
} from "../server/testing/dashboard-routes.ts";
import {
  LEFT_KEY,
  OTHER_PROJECT_KEY,
  OWNER_KEY,
  PERSONS_KEY,
  READ_KEY,
} from "../server/testing/dashboards.ts";
import { onEachDatabase, portableSql } from "../server/testing/databases.ts";

const make = (body: object) => ask("dashboards/", { method: "POST", body });

onEachDatabase("Dashboards", (it) => {
  it.effect("gives a new project one dashboard with its default insights", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      expect(dashboard.creation_mode).toBe("template");
      expect(dashboard.tiles.map((tile) => tile.insight.name)).toEqual([
        "Events per day",
        "Top events",
        "Open errors",
      ]);
      expect((yield* ask("dashboards/")).body).toMatchObject({ count: 1 });
      expect((yield* ask("dashboards/", { project: 2 })).body).toMatchObject({
        count: 1,
      });
    }),
  );

  it.effect("writes nothing when dashboards are read", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      yield* portableSql("delete from dashboard_tiles");
      yield* portableSql("delete from dashboards");
      yield* portableSql("delete from insights");
      expect((yield* ask("dashboards/", { key: READ_KEY })).body).toMatchObject(
        { count: 0, results: [] },
      );
      expect((yield* ask("dashboards/", { key: OWNER_KEY })).status).toBe(200);
      expect((yield* ask("dashboards/99999/", { key: READ_KEY })).status).toBe(
        404,
      );
      expect((yield* ask("dashboards/1/")).status).toBe(404);
      for (const table of ["dashboards", "insights", "dashboard_tiles"]) {
        expect(yield* portableSql(`select id from ${table}`)).toEqual([]);
      }
    }),
  );

  it.effect("adds, edits, reorders and removes a panel", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      const created = yield* ask("insights/", {
        method: "POST",
        body: {
          name: "Persons",
          query: panel("select count(*) as n from persons"),
          dashboards: [dashboard.id],
        },
      });
      expect(created.status).toBe(201);
      const insight = decodeInsight(created.body);
      expect(insight.dashboards).toEqual([dashboard.id]);
      expect(insight.created_by?.email).toBe("alice@example.com");
      expect(insight.short_id).toMatch(/^[\dA-Za-z]{8}$/u);

      const renamed = yield* ask(`insights/${insight.short_id}/`, {
        method: "PATCH",
        body: { name: "People" },
      });
      expect(decodeInsight(renamed.body).name).toBe("People");
      const replaced = yield* ask(`insights/${insight.short_id}/`, {
        method: "PUT",
        body: { name: "People" },
      });
      expect(decodeInsight(replaced.body).name).toBe("People");
      const kept = yield* ask(`dashboards/${dashboard.id}/`, {
        method: "PUT",
        body: { name: dashboard.name },
      });
      expect(decodeDashboard(kept.body).name).toBe(dashboard.name);

      const added = yield* theDashboard;
      expect(added.tiles.map((tile) => tile.insight.name)).toEqual([
        "Events per day",
        "Top events",
        "Open errors",
        "People",
      ]);
      const tiles = added.tiles.toReversed().map((tile, y) => ({
        id: tile.id,
        layouts: { sm: { x: 0, y, w: 12, h: 1 } },
      }));
      const reordered = yield* ask(`dashboards/${dashboard.id}/`, {
        method: "PATCH",
        body: { tiles },
      });
      expect(reordered.status).toBe(200);
      expect(
        decodeDashboard(reordered.body).tiles.map((tile) => tile.insight.name),
      ).toEqual(["People", "Open errors", "Top events", "Events per day"]);

      const people = added.tiles.at(-1);
      const removed = yield* ask(`dashboards/${dashboard.id}/`, {
        method: "PATCH",
        body: { tiles: [{ id: people?.id, deleted: true }] },
      });
      expect(
        decodeDashboard(removed.body).tiles.map((tile) => tile.insight.name),
      ).toEqual(["Open errors", "Top events", "Events per day"]);
      expect(
        decodeInsight((yield* ask(`insights/${insight.id}/`)).body).dashboards,
      ).toEqual([]);
    }),
  );

  it.effect("copies a dashboard with the insights it shows", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const source = yield* theDashboard;
      const [first, ...kept] = source.tiles;
      yield* ask(`dashboards/${source.id}/`, {
        method: "PATCH",
        body: {
          filters: { date_from: "-7d" },
          tiles: [{ id: first?.id, deleted: true }],
        },
      });
      const made = yield* make({ name: "Copy", use_dashboard: source.id });
      expect(made).toMatchObject({
        status: 201,
        body: {
          name: "Copy",
          creation_mode: "duplicate",
          filters: { date_from: "-7d" },
        },
      });
      const shown = ({ insight, layouts }: (typeof kept)[number]) => ({
        insight: insight.id,
        layouts,
      });
      expect(
        decodeDashboard(made.body).tiles.map((tile) => shown(tile)),
      ).toEqual(kept.map((tile) => shown(tile)));
      expect((yield* theDashboard).tiles).toHaveLength(kept.length);
      for (const body of [
        { name: "Missing", use_dashboard: 9999 },
        { name: "Another project's", use_dashboard: 2 },
        { name: "Deep", use_dashboard: source.id, duplicate_tiles: true },
      ]) {
        expect((yield* make(body)).status).toBe(400);
      }
      expect((yield* ask("dashboards/")).body).toMatchObject({ count: 2 });
    }),
  );

  it.effect("refuses what PostHog refuses", () =>
    Effect.gen(function* test() {
      yield* seedDashboards;
      const dashboard = yield* theDashboard;
      expect(
        (yield* ask(`dashboards/${dashboard.id}/`, { method: "DELETE" }))
          .status,
      ).toBe(405);
      expect(
        yield* ask(`dashboards/${dashboard.id}/`, {
          method: "PATCH",
          body: { tiles: [{ id: 999_999, deleted: true }] },
        }),
      ).toMatchObject({ status: 400, body: { attr: "tiles" } });
      expect(
        (yield* ask(`dashboards/${dashboard.id}/`, {
          method: "PATCH",
          body: {
            tiles: [
              {
                id: dashboard.tiles.at(0)?.id,
                layouts: { sm: { x: 8, y: 0, w: 6, h: 1 } },
              },
            ],
          },
        })).status,
      ).toBe(400);
      expect(
        (yield* ask("insights/", {
          method: "POST",
          body: { query: panel("select 1 as n"), dashboards: [dashboard.id] },
          project: 2,
        })).status,
      ).toBe(400);
      expect(
        (yield* ask(`dashboards/${dashboard.id}/`, { project: 2 })).status,
      ).toBe(404);
    }),
  );

  it.effect(
    "serves only members of the organization, with the right scope",
    () =>
      Effect.gen(function* test() {
        yield* seedDashboards;
        const dashboard = yield* theDashboard;
        expect((yield* ask("dashboards/", { key: OWNER_KEY })).status).toBe(
          200,
        );
        expect(yield* ask("dashboards/", { key: LEFT_KEY })).toMatchObject({
          status: 403,
          body: { code: "permission_denied" },
        });
        expect((yield* ask(`insights/`, { key: LEFT_KEY })).status).toBe(403);
        expect(
          (yield* ask(`dashboards/${dashboard.id}/`, {
            key: OTHER_PROJECT_KEY,
          })).status,
        ).toBe(403);
        expect((yield* ask("insights/", { key: READ_KEY })).status).toBe(200);
        expect((yield* ask("dashboards/", { key: READ_KEY })).status).toBe(200);
        expect((yield* ask("dashboards/", { key: PERSONS_KEY })).status).toBe(
          403,
        );
        expect((yield* ask("insights/", { key: PERSONS_KEY })).status).toBe(
          403,
        );
        expect(
          (yield* ask(`dashboards/${dashboard.id}/`, {
            key: READ_KEY,
            method: "PATCH",
            body: { name: "mine" },
          })).status,
        ).toBe(403);
        expect((yield* ask("dashboards/", { key: "phx_nobody" })).status).toBe(
          401,
        );
      }),
  );
});
