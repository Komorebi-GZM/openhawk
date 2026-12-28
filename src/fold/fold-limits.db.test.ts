import { expect } from "@effect/vitest";
import { Effect } from "effect";

import { onEachDatabase } from "../server/testing/databases.ts";
import { at, event, later, position } from "../server/testing/fold-pages.ts";
import { foldRows, stored } from "../server/testing/fold-records.ts";
import { addProject } from "../server/testing/projects.ts";
import { Fold, FoldStatus } from "./fold.ts";

const APPLIED = { _tag: "Applied", quarantined: [] };
const counts = stored("select event, count from event_counts order by event");

const hoursFrom = (time: number, hours: number) =>
  new Date(time + hours * 3_600_000).toISOString();

const age = (hours: number) =>
  stored(`update basin_receipt_window
    set rotated_at = '${hoursFrom(Date.now(), -hours)}'`);

const group = (set: object) => ({
  $group_type: "company",
  $group_key: "acme",
  $group_set: set,
});

const full = (length: number) =>
  Object.fromEntries(
    Array.from({ length }, (_item, index) => [`k${index.toString(16)}`, true]),
  );

onEachDatabase("Fold limits", (it) => {
  it.effect(
    "declines the edit that takes a profile over 655,360 bytes of jsonb, or a group over one mebibyte",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const fits = "x".repeat(655_277);
        const groupFits = "x".repeat(1_048_556);
        const lengths = stored(
          "select l.distinct_id as actor, length(p.properties ->> 'bulk') as length from persons p join person_distinct_ids l on l.person_id = p.id order by l.distinct_id",
        );
        yield* foldRows(null, 1, [
          event(1, "visit", "ann"),
          event(2, "visit", "bob"),
        ]);
        yield* foldRows(1, 2, [
          event(3, "$set", "ann", { $set: { bulk: fits } }),
          event(4, "$set", "bob", { $set: { bulk: `${fits}x` } }),
          event(5, "$groupidentify", "ann", group({ bulk: groupFits })),
          event(6, "$groupidentify", "ann", {
            ...group({ bulk: `${groupFits}x` }),
            $group_key: "shop",
          }),
        ]);
        expect(
          yield* stored(
            "select group_key as company, length(group_properties ->> 'bulk') as length from groups order by group_key",
          ),
        ).toEqual([
          { company: "acme", length: groupFits.length },
          { company: "shop", length: null },
        ]);
        expect(yield* lengths).toEqual([
          { actor: "ann", length: fits.length },
          { actor: "bob", length: null },
        ]);
      }),
  );

  it.effect("counts replaced and removed properties toward the limit", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const most = 655_360 - 8 - (8 + 19 + 36) - (8 + 4);
      yield* foldRows(null, 1, [
        event(1, "visit", "ann"),
        event(2, "$set", "ann", { $set: { bulk: "x".repeat(most - 18) } }),
        event(3, "$set", "ann", { $set: { aa: 1 } }),
        event(4, "$set", "ann", { $set: { aa: 2, bb: "" } }),
        event(5, "$set", "ann", { $set: { aa: "12345678" } }),
        event(6, "$set", "ann", { $set: { aa: "123456789" } }),
        event(7, "$set", "ann", { $unset: ["aa"], $set: { bb: "12345678" } }),
        event(8, "$set", "ann", { $set_once: { aa: "", bb: "" } }),
      ]);
      expect(
        yield* stored(`select properties ->> 'aa' as aa, properties ->> 'bb' as bb,
          length(properties ->> 'bulk') as bulk from persons`),
      ).toEqual([{ aa: null, bb: "12345678", bulk: most - 18 }]);
    }),
  );

  it.effect(
    "folds thousands of small edits to one nearly full profile and group in seconds",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        yield* foldRows(null, 1, [
          event(1, "$set", "ann", { $set: full(46_000) }),
          event(2, "$groupidentify", "ann", group(full(74_000))),
        ]);
        const edits = Array.from({ length: 1000 }, (_item, index) => index + 3);
        yield* foldRows(
          1,
          2,
          edits.flatMap((index) => [
            event(index, "visit", "ann", { $set: { k1: index } }),
            event(index, "$groupidentify", "ann", group({ k1: index })),
          ]),
        );
        expect(
          yield* stored(`select cast(properties ->> 'k1' as integer) as person,
            (select cast(group_properties ->> 'k1' as integer) from groups) as company
            from persons`),
        ).toEqual([{ person: 1002, company: 1002 }]);
      }),
    20_000,
  );

  it.effect(
    "folds a page that touches forty large profiles",
    () =>
      Effect.gen(function* () {
        yield* addProject("phc_a");
        const actors = Array.from(
          { length: 40 },
          (_item, index) => `p-${index}`,
        );
        const bulk = "é".repeat(320_000);
        for (const [index, actor] of actors.entries()) {
          yield* foldRows(index === 0 ? null : index, index + 1, [
            event(index, "$set", actor, { $set: { bulk, turn: 0 } }),
          ]);
        }
        const rows = [1, 2].flatMap((turn) =>
          actors.map((actor, index) =>
            event(turn * 100 + index, "$set", actor, { $set: { turn } }),
          ),
        );
        expect(yield* foldRows(40, 41, rows)).toEqual(APPLIED);
        expect(
          yield* stored(`select cast(properties ->> 'turn' as integer) as turn, length(properties ->> 'bulk') as length,
          count(*) as people from persons group by 1, 2`),
        ).toEqual([
          {
            turn: 2,
            length: 320_000,
            people: 40,
          },
        ]);
        expect(yield* counts).toEqual([{ event: "$set", count: 120 }]);
      }),
    60_000,
  );

  it.effect("keeps receipts for one to two weeks", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const fold = yield* Fold;
      const rotate = fold.apply({ _tag: "RotateReceipts", behind: false });
      yield* age(1);
      yield* foldRows(null, 1, [event(1, "visit", "ann")]);
      yield* age(167);
      expect(yield* rotate).toBe(false);
      yield* age(169);
      expect(yield* rotate).toBe(true);
      expect(yield* rotate).toBe(false);
      yield* foldRows(1, 2, [
        event(1, "visit", "ann"),
        event(2, "visit", "ann"),
      ]);
      expect(yield* counts).toEqual([{ event: "visit", count: 2 }]);
      yield* age(169);
      expect(yield* rotate).toBe(true);
      expect(yield* stored("select uuid from basin_receipts")).toEqual([
        { uuid: event(2, "", "").uuid },
      ]);
    }),
  );

  it.effect("keeps receipts for another week while the fold is behind", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const fold = yield* Fold;
      const rotate = (behind: boolean) =>
        fold.apply({ _tag: "RotateReceipts", behind });
      yield* age(1);
      yield* foldRows(null, 1, [event(1, "visit", "ann")]);
      yield* age(335);
      expect(yield* rotate(true)).toBe(false);
      expect(yield* rotate(false)).toBe(true);
      yield* age(337);
      expect(yield* rotate(true)).toBe(true);
    }),
  );

  it.effect("drops events older than the project's retention", () =>
    Effect.gen(function* () {
      const { id: projectId } = yield* addProject("phc_a");
      const fold = yield* Fold;
      const now = hoursFrom(Date.parse(at), 2558 * 24);
      yield* fold.apply({ _tag: "AdvanceRetention", projectId, now });
      const earlier = hoursFrom(Date.parse(at), -48);
      yield* fold.apply({ _tag: "AdvanceRetention", projectId, now: earlier });
      yield* foldRows(null, 1, [
        { ...event(1, "old", "ann"), timestamp: "2026-12-07T11:59:59.999Z" },
        event(2, "kept", "ann"),
      ]);
      expect(yield* counts).toEqual([{ event: "kept", count: 1 }]);
    }),
  );

  it.effect("remembers how long the same cursor has been failing", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const status = yield* FoldStatus;
      expect(yield* status.failuresAt(null)).toBe(0);
      const first = yield* status.block("broken");
      expect(first).toMatchObject({ failures: 1, cursor: null });
      expect(yield* status.block("broken")).toMatchObject({
        failures: 2,
        blockedSince: first?.blockedSince,
      });
      expect(yield* status.failuresAt(null)).toBe(2);
      expect(yield* status.failuresAt(position(1))).toBe(0);
      yield* foldRows(null, 1, []);
      expect(yield* status.block("broken")).toMatchObject({
        failures: 1,
        cursor: position(1),
      });
      expect(yield* status.failuresAt(position(1))).toBe(1);
      expect(yield* status.unblock).toMatchObject({ failures: 1 });
      expect(yield* status.unblock).toBeNull();
    }),
  );

  it.effect("hides an erased event from its earliest erased copy on", () =>
    Effect.gen(function* () {
      yield* addProject("phc_a");
      const fold = yield* Fold;
      yield* fold.apply({
        _tag: "DeletePersons",
        projectId: 1,
        target: { distinctIds: ["ann"] },
        flags: {
          deleteEvents: true,
          deleteRecordings: false,
          keepPerson: true,
        },
      });
      const hidden = stored("select hide_after from basin_hidden_receipts");
      const copy = event(1, "visit", "ann");
      yield* foldRows(null, 1, [{ ...copy, received_at: later }]);
      expect(yield* hidden).toEqual([{ hide_after: later }]);
      yield* foldRows(1, 2, [copy]);
      expect(yield* hidden).toEqual([{ hide_after: at }]);
      yield* foldRows(2, 3, [{ ...copy, received_at: later }]);
      expect(yield* hidden).toEqual([{ hide_after: at }]);
      expect(yield* counts).toEqual([]);
    }),
  );
});
