import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import { at, event, later, position } from "../server/testing/fold-pages.ts";
import { block, foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";
import { Fold, FoldStatus } from "./fold.ts";

const APPLIED = { _tag: "Applied", quarantined: [] };
const MOVED = { _tag: "CursorMoved" };
const EVERYTHING = {
  deleteEvents: true,
  deleteRecordings: true,
  keepPerson: false,
};

const people = stored(`
  select l.distinct_id as id, p.root_distinct_id as root, p.properties
  from person_distinct_ids l join persons p on p.id = l.person_id
  order by l.distinct_id`);
const counts = stored("select event, count from event_counts order by event");

const group = (index: number, type: string, key: string) =>
  event(index, "$groupidentify", "ann", {
    $group_type: type,
    $group_key: key,
    $group_set: { size: index },
  });

onEachDatabase("Fold", (it) => {
  it.effect("merges an anonymous person into the identified one", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* foldRows(null, 1, [
        event(1, "visit", "anon", { $set: { from: "ad", plan: "free" } }),
        event(2, "visit", "ann", { $set: { plan: "pro" } }),
      ]);
      const outcome = yield* foldRows(1, 2, [
        event(3, "$identify", "ann", {
          $anon_distinct_id: "anon",
          $set: { name: "Ann" },
          $set_once: { from: "search", first: "yes" },
        }),
      ]);
      expect(outcome).toEqual(APPLIED);
      const person = {
        root: "ann",
        properties: {
          $creator_event_uuid: event(2, "", "").uuid,
          from: "ad",
          plan: "pro",
          name: "Ann",
          first: "yes",
        },
      };
      expect(yield* people).toEqual([
        { id: "ann", ...person },
        { id: "anon", ...person },
      ]);
      expect(
        yield* stored("select distinct_id from basin_identity_outbox"),
      ).toEqual([{ distinct_id: "anon" }]);
    }),
  );

  it.effect("applies profile edits in capture order", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      yield* foldRows(null, 1, [
        event(1, "$set", "ann", { $set: { plan: "free", old: 1 } }),
        event(2, "$set", "ann", {
          $set: { plan: "pro" },
          $set_once: { plan: "late", old: 2, first: 1 },
        }),
        event(3, "$set", "ann", { $unset: ["old"] }),
        event(4, "$set", "ann", { $set_once: { old: 3 } }),
      ]);
      expect((yield* people)[0]?.["properties"]).toEqual({
        $creator_event_uuid: event(1, "", "").uuid,
        plan: "pro",
        old: 3,
        first: 1,
      });
    }),
  );

  it.effect("counts an event once however often it is delivered", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const status = yield* FoldStatus;
      const rows = [event(1, "visit", "ann"), event(2, "visit", "ann")];
      expect((yield* status.positions).cursor).toBeNull();
      expect(yield* foldRows(null, 1, rows)).toEqual(APPLIED);
      expect(yield* foldRows(null, 1, rows)).toEqual(MOVED);
      expect(yield* foldRows(7, 8, [event(9, "visit", "ann")])).toEqual(MOVED);
      expect((yield* status.positions).cursor).toEqual(position(1));
      expect(
        yield* foldRows(1, 2, [...rows, event(3, "visit", "ann")]),
      ).toEqual(APPLIED);
      expect(yield* counts).toEqual([{ event: "visit", count: 3 }]);
      expect((yield* status.positions).cursor).toEqual(position(2));
    }),
  );

  it.effect(
    "drops what a deleted person sent up to the deletion, and nothing later",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const fold = yield* Fold;
        yield* foldRows(null, 1, [
          event(1, "visit", "ann", { $set: { old: true } }),
          event(2, "visit", "ann-alias"),
          event(3, "$create_alias", "ann", { alias: "ann-alias" }),
        ]);
        const deleted = yield* fold.apply({
          _tag: "DeletePersons",
          projectId: 1,
          target: { distinctIds: ["ann-alias"] },
          flags: EVERYTHING,
        });
        expect(deleted).toEqual({ found: 1, sessions: [] });
        expect(yield* people).toEqual([]);

        const [fence] = yield* stored(
          "select cutoff_received_at as cutoff from basin_erasure where distinct_id = 'ann'",
        );
        const cutoff = String(fence?.["cutoff"]);
        const after = new Date(Date.parse(cutoff) + 1).toISOString();
        yield* foldRows(1, 2, [
          { ...event(4, "late", "ann"), received_at: cutoff },
          {
            ...event(5, "back", "ann", { $set: { new: true } }),
            received_at: after,
          },
        ]);
        expect((yield* counts).map((row) => row["event"])).toEqual([
          "$create_alias",
          "back",
          "visit",
        ]);
        expect(yield* people).toEqual([
          {
            id: "ann",
            root: "ann",
            properties: {
              $creator_event_uuid: event(5, "", "").uuid,
              new: true,
            },
          },
        ]);
      }),
  );

  it.effect(
    "ends in the same state whether a delete or a page wins the race",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const fold = yield* Fold;
        yield* foldRows(null, 1, [
          event(1, "visit", "ann"),
          event(2, "visit", "bob"),
        ]);
        for (let page = 1; page < 9; page += 1) {
          yield* Effect.all(
            [
              foldRows(page, page + 1, [
                event(page * 10, "$identify", "bob", {
                  $anon_distinct_id: `anon-${page}`,
                  $set: { page },
                }),
                event(page * 10 + 1, "visit", "ann", { $set: { page } }),
              ]),
              fold.apply({
                _tag: "DeletePersons",
                projectId: 1,
                target: { distinctIds: ["ann"] },
                flags: EVERYTHING,
              }),
            ],
            { concurrency: 2 },
          );
          const found = yield* people;
          expect(found.map((row) => row["id"])).not.toContain("ann");
          expect(found).toHaveLength(page + 1);
        }
        expect((yield* (yield* FoldStatus).positions).cursor).toEqual(
          position(9),
        );
      }),
  );

  it.effect(
    "writes nothing for a page with a bad row until it is set aside",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* addProject("phc_b");
        const status = yield* FoldStatus;
        const good = { ...event(1, "visit", "ann"), project_id: 2 };
        const bad = {
          ...block(2, "s-1", "ann", at),
          session_id: "another",
        };
        const rows = [good, event(3, "visit", "ann"), bad];
        const failure = yield* Effect.flip(foldRows(null, 1, rows));
        expect(failure).toMatchObject({ state: "OH003" });
        expect((yield* status.positions).cursor).toBeNull();
        expect(yield* counts).toEqual([]);

        expect(yield* foldRows(null, 1, rows, "failing")).toEqual({
          _tag: "Applied",
          quarantined: [
            {
              projectId: 1,
              rows: 2,
              sqlstate: "OH003",
              error: "Recording scope mismatch",
            },
          ],
        });
        expect(
          yield* stored("select project_id, count from event_counts"),
        ).toEqual([{ project_id: 2, count: 1 }]);
        expect(yield* status.quarantined).toMatchObject({
          pages: 1,
          projects: 1,
          rows: 2,
        });
        expect((yield* status.positions).cursor).toEqual(position(1));
      }),
  );

  it.effect("fails a page for a project that never existed", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        foldRows(null, 1, [event(1, "visit", "ann")]),
      );
      expect(failure).toMatchObject({ state: "OH001" });
    }),
  );

  it.effect(
    "credits a recording block once and never revives a deleted session",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const fold = yield* Fold;
        const sessions = stored(
          "select session_id as id, cast(count(*) as int) as blocks from session_recording_blocks group by session_id order by session_id",
        );
        yield* foldRows(null, 1, [
          block(1, "s-1", "ann", at),
          block(1, "s-1", "ann", at),
          block(2, "s-1", "ann", later),
          block(3, "s-2", "ann", at),
        ]);
        expect(yield* sessions).toEqual([
          { id: "s-1", blocks: 2 },
          { id: "s-2", blocks: 1 },
        ]);
        expect(
          yield* fold.apply({
            _tag: "DeleteRecordings",
            projectId: 1,
            sessionIds: ["s-1", "s-1"],
          }),
        ).toEqual([{ projectId: 1, sessionId: "s-1", generation: 0 }]);
        yield* foldRows(1, 2, [block(4, "s-1", "ann", later)]);
        expect(yield* sessions).toEqual([{ id: "s-2", blocks: 1 }]);
        expect(
          yield* stored(
            "select session_id as id, generation from replay_erasures",
          ),
        ).toEqual([{ id: "s-1", generation: 1 }]);
      }),
  );

  it.effect(
    "gives groups five slots and clears one when its type is reassigned",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const fold = yield* Fold;
        yield* foldRows(
          null,
          1,
          ["a", "b", "c", "d", "e", "f"].map((type, index) =>
            group(index, type, "acme"),
          ),
        );
        const groups = stored(`
        select m.group_type as type, g.group_properties as properties
        from group_type_mappings m left join groups g
          on g.project_id = m.project_id and g.group_type_index = m.group_type_index
        order by m.group_type_index`);
        const kept: object[] = ["a", "b", "c", "d", "e"].map((type, size) => ({
          type,
          properties: { size },
        }));
        expect(yield* groups).toEqual(kept);
        const reassign = (from: string, to: string, projectId = 1) =>
          fold.apply({ _tag: "ReassignGroup", projectId, index: 1, from, to });
        expect(yield* reassign("a", "z")).toBe("NotCurrent");
        expect(yield* reassign("b", "c")).toBe("NotCurrent");
        expect(yield* reassign("b", "z", 9)).toBe("ProjectUnavailable");
        expect(yield* groups).toEqual(kept);
        expect(yield* reassign("b", "z")).toBe("Reassigned");
        expect(yield* groups).toEqual([
          kept[0],
          { type: "z", properties: null },
          ...kept.slice(2),
        ]);
      }),
  );

  it.effect("deletes a person by ID, and keeps one it was told to keep", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const fold = yield* Fold;
      yield* foldRows(null, 1, [
        event(1, "visit", "ann"),
        event(2, "visit", "bob"),
        block(3, "s-ann", "ann", at),
        block(4, "s-bob", "bob", at),
      ]);
      const [ann] = yield* stored(
        "select id from persons where root_distinct_id = 'ann'",
      );
      const personIds = [String(ann?.["id"]), event(9, "", "").uuid];
      const erase = (
        projectId: number,
        keepPerson: boolean,
        ids: readonly string[] = personIds,
      ) =>
        fold.apply({
          _tag: "DeletePersons",
          projectId,
          target: { personIds: ids },
          flags: { deleteEvents: false, deleteRecordings: true, keepPerson },
        });
      expect(yield* erase(2, false)).toEqual({ found: 0, sessions: [] });
      const sessions = [{ projectId: 1, sessionId: "s-ann", generation: 0 }];
      expect(yield* erase(1, true)).toEqual({ found: 1, sessions });
      expect(yield* people).toHaveLength(2);
      const upper = personIds.map((id) => id.toUpperCase());
      expect(yield* erase(1, false, upper)).toEqual({ found: 1, sessions: [] });
      expect((yield* people).map((row) => row["id"])).toEqual(["bob"]);
      expect(
        yield* stored("select session_id as id from session_recordings"),
      ).toEqual([{ id: "s-bob" }]);
    }),
  );
});
