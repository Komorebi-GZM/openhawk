import { useSearch } from "@tanstack/react-router";
import { Effect, Option, Schema } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";

import type { Swap } from "@/client/panels/tile-moves";
import { swapChanges } from "@/client/panels/tile-moves";
import {
  Dashboard as DashboardSchema,
  DashboardList,
} from "@/server/api/dashboards-definition";
import { drawable } from "@/server/api/insight-query";
import type { InsightQuery } from "@/server/api/insight-query";

import type { ActionAtom } from "./atoms.ts";
import { action, api, idle, queryFamily } from "./atoms.ts";
import { projectAtom } from "./projects.ts";
import { dataOf, useResult } from "./use-result.ts";

export type PanelQuery = InsightQuery;

export const panelQueryOf = (query: unknown): PanelQuery | undefined =>
  Option.getOrUndefined(drawable(query));

export type Dashboard = typeof DashboardSchema.Type;
export type Tile = Dashboard["tiles"][number];

export const titleOf = ({ insight }: Tile) => insight.name ?? "Untitled";

const ofProject = (projectId: number) => ({ project_id: String(projectId) });

export const dashboardKeys = {
  list: (projectId: number) => `dashboards:${projectId}`,
  one: (projectId: number) => `dashboard:${projectId}`,
  panels: (projectId: number) => `panel:${projectId}`,
};

export const dashboardListAtom = queryFamily(
  (projectId: number) =>
    api((client) =>
      client.dashboards.listDashboards({
        params: ofProject(projectId),
        query: { limit: "1000" },
      }),
    ),
  (projectId) => ({
    keys: [dashboardKeys.list(projectId)],
    refetchOnFocus: true,
    serial: { key: `dashboards:${projectId}`, schema: DashboardList },
  }),
);

export const dashboardAtom = queryFamily(
  ({
    projectId,
    dashboardId,
  }: {
    readonly projectId: number;
    readonly dashboardId: number | null;
  }) =>
    dashboardId === null
      ? Effect.succeed(null)
      : api((client) =>
          client.dashboards.getDashboard({
            params: { ...ofProject(projectId), id: String(dashboardId) },
          }),
        ),
  ({ projectId, dashboardId }) => ({
    keys: [dashboardKeys.one(projectId)],
    refetchOnFocus: true,
    serial: {
      key: `dashboard:${projectId}:${dashboardId}`,
      schema: Schema.NullOr(DashboardSchema),
    },
  }),
);

interface Choice {
  readonly id: number;
  readonly creation_mode: string;
}

export const selectedDashboard = (
  choices: readonly Choice[],
  requested: number | undefined,
  primary: number | null | undefined,
): number | null =>
  requested ??
  choices.find((row) => row.id === primary)?.id ??
  (choices.find((row) => row.creation_mode === "template") ?? choices.at(0))
    ?.id ??
  null;

export const useActiveDashboard = (projectId: number) => {
  const { dashboard: requested } = useSearch({ from: "/project/$projectId/" });
  const list = useResult(dashboardListAtom(projectId));
  const choices = dataOf(list)?.results ?? [];
  const project = useResult(projectAtom(projectId));
  const detailAtom =
    AsyncResult.isSuccess(list.result) &&
    (requested !== undefined || !AsyncResult.isInitial(project.result))
      ? dashboardAtom({
          projectId,
          dashboardId: selectedDashboard(
            choices,
            requested,
            dataOf(project)?.primary_dashboard,
          ),
        })
      : idle;
  const detail = useResult(detailAtom);
  return { list, choices, detail, requested };
};

export type DashboardNaming = ActionAtom<string, Dashboard>;

export const createDashboard = Atom.family(
  (projectId: number): DashboardNaming =>
    action(
      (name: string) =>
        api((client) =>
          client.dashboards.createDashboard({
            params: ofProject(projectId),
            payload: { name },
          }),
        ),
      () => [dashboardKeys.list(projectId)],
    ),
);

interface OneDashboard {
  readonly projectId: number;
  readonly dashboardId: number;
}

export const renameDashboard = Atom.family(
  ({ projectId, dashboardId }: OneDashboard): DashboardNaming =>
    action(
      (name: string, get) =>
        api((client) =>
          client.dashboards.updateDashboard({
            params: { ...ofProject(projectId), id: String(dashboardId) },
            payload: { name },
          }),
        ).pipe(
          Effect.tap((renamed) =>
            Effect.sync(() => {
              const atom = dashboardAtom({ projectId, dashboardId });
              const shown = Option.getOrNull(AsyncResult.value(get(atom)));
              if (shown !== null) {
                get.set(atom, { ...shown, name: renamed.name });
              }
            }),
          ),
        ),
      () => [dashboardKeys.list(projectId)],
    ),
);

export const deleteDashboard = Atom.family(
  ({ projectId, dashboardId }: OneDashboard) =>
    action<void, Dashboard>(
      () =>
        api((client) =>
          client.dashboards.updateDashboard({
            params: { ...ofProject(projectId), id: String(dashboardId) },
            payload: { deleted: true },
          }),
        ),
      () => [dashboardKeys.list(projectId)],
    ),
);

export interface PanelDraft {
  readonly name: string;
  readonly query: PanelQuery | undefined;
}

export const addPanel = Atom.family(
  ({ projectId, dashboardId }: OneDashboard) =>
    action(
      ({ name, query }: PanelDraft) =>
        query === undefined
          ? Effect.void
          : api((client) =>
              client.dashboards.createInsight({
                params: ofProject(projectId),
                payload: {
                  name,
                  query,
                  description: "",
                  dashboards: [dashboardId],
                },
              }),
            ),
      () => [dashboardKeys.one(projectId)],
    ),
);

export const removeTileAtom = Atom.family(
  ({ projectId, dashboardId }: OneDashboard) =>
    action(
      (tileId: number) =>
        api((client) =>
          client.dashboards.updateDashboard({
            params: { ...ofProject(projectId), id: String(dashboardId) },
            payload: { tiles: [{ id: tileId, deleted: true }] },
          }),
        ),
      () => [],
    ),
);

export const swapTilesAtom = Atom.family(
  ({ projectId, dashboardId }: OneDashboard) => {
    const params = { ...ofProject(projectId), id: String(dashboardId) };
    return action(
      (swap: Swap) =>
        api((client) =>
          Effect.flatMap(
            client.dashboards.getDashboard({ params }),
            (current) => {
              const tiles = swapChanges(current.tiles, swap);
              return tiles.length === 0
                ? Effect.succeed(current)
                : client.dashboards.updateDashboard({
                    params,
                    payload: { tiles },
                  });
            },
          ),
        ),
      () => [],
    );
  },
);
