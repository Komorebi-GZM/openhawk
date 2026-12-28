import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";

import type { LakeResources } from "../../cloud/lake/lake.ts";
import { LAKE_EVENTS } from "../../cloud/lake/lake.ts";
import type { TestServices } from "../testing/admin-database.ts";
import { adminLayer } from "../testing/admin-database.ts";
import { withLake } from "../testing/identity-build-db.ts";
import {
  insertBuildRows,
  localIdentityCatalog,
  standInLake,
  standInSql,
} from "../testing/identity-build.ts";
import { compactPages } from "../testing/identity-publisher-db.ts";
import { withFaults } from "../testing/identity-publisher-faults.ts";
import { archiveQuery } from "../testing/issue-archive.ts";
import { query } from "../testing/persons-fixture.ts";
import { readEvents } from "./basin-reader.ts";
import { EventQuery } from "./event-query.ts";
import type { BuildWriter } from "./identity-build.ts";
import { identityState } from "./identity-log.ts";
import {
  collectIdentityBuilds,
  publishIdentityBuild,
} from "./identity-publisher.ts";

const ALIASES = 5000;
const PERSONS = ALIASES / 10;
const ROUNDS = 2;
const MERGES_PER_PHASE = 100;
const ERASURES_PER_PHASE = 20;
const OLD = "2026-12-07T12:00:00.000Z";
const CUTOFF = "2026-12-08T00:00:00.000000Z";

const lakeResources: LakeResources = {
  bucket: { get: async () => null, head: async () => null },
  catalog: {
    accountId: "e2e",
    bucket: "e2e",
    warehouse: "e2e",
    catalogUri: "https://e2e.invalid/catalog",
    sqlUrl: "https://e2e.invalid/sql",
  },
  token: "e2e",
};

type Lake = ReturnType<typeof standInLake>;
const transportOf = (lake: Lake) => ({
  lake: lakeResources,
  client: HttpClient.make((request) =>
    Effect.sync(() => {
      if (!(request.body instanceof HttpBody.Uint8Array)) {
        throw new Error("Unexpected request");
      }
      const body: unknown = JSON.parse(
        new TextDecoder().decode(request.body.body),
      );
      const statement = lake.db.prepare(
        standInSql(
          String(
            typeof body === "object" && body !== null
              ? Reflect.get(body, "query")
              : undefined,
          ),
        ),
      );
      const rows = statement.all();
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          success: true,
          result: {
            rows,
            schema: statement.columns().map(({ name }) => ({ name })),
          },
        }),
      );
    }),
  ),
});
const inLake = <Value, Failure>(
  lake: Lake,
  effect: Effect.Effect<Value, Failure, EventQuery | TestServices>,
) =>
  effect.pipe(
    Effect.provideService(EventQuery, archiveQuery(transportOf(lake))),
    Effect.orDie,
  );

const modelEvents: string[] = [];
const model = {
  personOf: new Map<string, number>(),
  erased: new Set<string>(),
  events: modelEvents,
};
const personOf = (alias: string) =>
  model.personOf.get(alias) ?? Number(alias.slice(1));
const expected = () => {
  const persons = new Set<number>();
  let count = 0;
  for (const alias of model.events) {
    if (!model.erased.has(alias)) {
      count += 1;
      persons.add(personOf(alias));
    }
  }
  return { users: persons.size, count };
};

const churn = (lake: Lake, round: number, phase: number) =>
  Effect.gen(function* change() {
    const merges: [string, number][] = [];
    for (let index = 0; index < MERGES_PER_PHASE; index += 1) {
      const person =
        ((round * 7919 + phase * 104_729 + index * 7) % PERSONS) * 10 + 10;
      merges.push([
        `late${String(round)}_${String(phase)}_${String(index)}`,
        person,
      ]);
    }
    const erasures: string[] = [];
    for (let index = 0; index < ERASURES_PER_PHASE; index += 1) {
      const erased =
        ((round * 15_485_863 + phase * 32_452_843 + index * 13) % PERSONS) *
          10 +
        10;
      erasures.push(`a${String(erased)}`);
    }
    yield* query(`
      insert into person_distinct_ids (project_id, distinct_id, person_id)
      select 1, d, md5('p' || k)::uuid
      from unnest(array[${merges.map(([alias]) => `'${alias}'`).join(",")}]::text[],
        array[${merges.map(([, person]) => String(person)).join(",")}]::int[]) as m(d, k)`);
    yield* query(`
      insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
      select 1, d, '${CUTOFF}' from unnest(array[${erasures.map((alias) => `'${alias}'`).join(",")}]::text[]) d
      on conflict (project_id, distinct_id) do nothing`);
    const insert = lake.db.prepare(
      `INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, session_id, fingerprint, kind, request_index) VALUES (1, ?, '$pageview', ?, '{}', ?, ?, NULL, NULL, 'event', 0)`,
    );
    lake.db.exec("BEGIN");
    for (const [index, [alias]] of merges.entries()) {
      const id = (round * 100 + phase) * 10_000 + index;
      insert.run(
        `00000000-0000-4000-9000-${id.toString(16).padStart(12, "0")}`,
        alias,
        OLD,
        OLD,
      );
    }
    lake.db.exec("COMMIT");
    for (const [alias, person] of merges) {
      model.personOf.set(alias, person);
      model.events.push(alias);
    }
    for (const alias of erasures) {
      model.erased.add(alias);
    }
  });

const decodeCount = Schema.decodeUnknownSync(
  Schema.Struct({ count: Schema.Number }),
);
const UNIQUE = "SELECT count(DISTINCT person_key) AS n FROM events";
const COUNT = "SELECT count(*) AS n FROM events";

layer(Layer.mergeAll(adminLayer, NodeServices.layer), {
  excludeTestServices: true,
})("identity publisher end to end", (it) => {
  it.effect(
    "publishes, compacts under churn, swaps, collects, and reads every count exactly",
    () =>
      Effect.gen(function* test() {
        yield* query(
          "truncate basin_erasure, person_distinct_ids, persons, basin_identity_outbox, basin_identity_state, projects restart identity cascade",
        );
        yield* query(
          "insert into projects (token, name) values ('phc_e2e', 'e2e')",
        );
        const fs = yield* FileSystem.FileSystem;
        const file = (yield* Path.Path).join(
          yield* fs.makeTempDirectoryScoped({ prefix: "openhawk-identity-" }),
          "lake.sqlite",
        );
        const lake = standInLake(file);
        lake.db.exec(
          "PRAGMA openhawk.journal_mode = OFF; PRAGMA openhawk.synchronous = OFF;",
        );
        lake.db.exec(
          "CREATE INDEX IF NOT EXISTS identity.identity_build ON identity_state(build_id, batch)",
        );
        const catalog = localIdentityCatalog({
          sink: (rows) => {
            lake.db.exec("BEGIN");
            insertBuildRows(lake.db, rows);
            lake.db.exec("COMMIT");
          },
          unsink: (rows) => {
            const remove = lake.db.prepare(
              "DELETE FROM identity.identity_state WHERE build_id = ? AND batch = ?",
            );
            for (const key of new Set(
              rows.map((row) => `${row.build_id}\u0000${String(row.batch)}`),
            )) {
              const [build, batch] = key.split("\u0000");
              remove.run(build ?? "", Number(batch));
            }
          },
        });
        catalog.install();
        const rowsOf = (build: string | undefined) =>
          decodeCount(
            lake.db
              .prepare(
                "SELECT count(*) AS count FROM identity.identity_state WHERE build_id = ?",
              )
              .get(build ?? ""),
          ).count;
        yield* query("set session_replication_role = replica");
        yield* query(`
          insert into persons (id, project_id, properties, root_distinct_id, root_generation)
          select md5('p' || i)::uuid, 1, '{}', 'u' || i, 0 from generate_series(1, ${String(ALIASES)}) i`);
        yield* query(`
          insert into person_distinct_ids (project_id, distinct_id, person_id)
          select 1, 'a' || i, md5('p' || i)::uuid from generate_series(1, ${String(ALIASES)}) i`);
        yield* query(`
          insert into basin_erasure (project_id, distinct_id, cutoff_received_at)
          select 1, 'a' || i, '${CUTOFF}' from generate_series(100, ${String(ALIASES)}, 100) i`);
        yield* query(`
          insert into basin_identity_outbox (project_id, distinct_id, seq)
          select 1, 'a' || i, i from generate_series(1, ${String(ALIASES)}) i`);
        yield* query(`
          insert into basin_identity_state (project_id, head, erasure_epoch)
          values (1, ${String(ALIASES)}, 1)`);
        yield* query("set session_replication_role = origin");
        yield* query("analyze");
        lake.db
          .exec(`WITH RECURSIVE c(i) AS (SELECT 10 UNION ALL SELECT i + 10 FROM c WHERE i + 10 <= ${String(ALIASES)})
          INSERT INTO ${LAKE_EVENTS} (project_id, uuid, event, distinct_id, properties, timestamp, received_at, session_id, fingerprint, kind, request_index) SELECT 1, printf('00000000-0000-4000-8000-%012x', i), '$pageview', 'a' || i, '{}',
            '${OLD}', '${OLD}', NULL, NULL, 'event', 0 FROM c`);
        for (let alias = 10; alias <= ALIASES; alias += 10) {
          model.events.push(`a${String(alias)}`);
        }
        for (let alias = 100; alias <= ALIASES; alias += 100) {
          model.erased.add(`a${String(alias)}`);
        }
        const writer: BuildWriter = yield* catalog.writer();
        const step = () =>
          inLake(
            lake,
            withLake((seq) => publishIdentityBuild(1, writer, seq)),
          );
        const exact = (phase: string) =>
          Effect.gen(function* check() {
            const users = yield* inLake(lake, readEvents(1, UNIQUE));
            const count = yield* inLake(lake, readEvents(1, COUNT));
            const want = expected();
            expect(Number(users.rows[0]?.["n"]), phase).toBe(want.users);
            expect(Number(count.rows[0]?.["n"]), phase).toBe(want.count);
          });
        expect((yield* step()).kind).toBe("published");
        expect((yield* step()).kind).toBe("current");
        yield* exact("published");
        for (let round = 1; round <= ROUNDS; round += 1) {
          yield* churn(lake, round, 0);
          yield* exact(`round ${String(round)} delta inline`);
          expect((yield* step()).kind).toBe("published");
          yield* exact(`round ${String(round)} hot batch`);
          const old = (yield* identityState(1))?.build?.id;
          let during = false;
          const result = yield* inLake(
            lake,
            withLake((seq) =>
              withFaults(
                writer,
                seq,
                {
                  afterWrite: Effect.suspend(() => {
                    if (during) {
                      return Effect.void;
                    }
                    during = true;
                    return Effect.gen(function* duringCompaction() {
                      yield* churn(lake, round, 1);
                      expect(
                        (yield* publishIdentityBuild(1, writer, seq)).kind,
                      ).toBe("published");
                      yield* churn(lake, round, 2);
                    });
                  }),
                },
                (faulty, faultySeq) =>
                  compactPages(1, faulty, faultySeq, {
                    soft: { rows: 1, bytes: 1e15, files: 1e6 },
                  }),
              ),
            ),
          );
          expect(result.kind).toBe("promoted");
          expect((yield* identityState(1))?.build?.id).not.toBe(old);
          yield* exact(`round ${String(round)} swapped`);
          expect(rowsOf(old)).toBeGreaterThan(0);
          const collected = yield* collectIdentityBuilds(writer, {
            graceMs: 0,
          });
          expect(collected.builds).toEqual([old]);
          expect(rowsOf(old)).toBe(0);
          yield* exact(`round ${String(round)} collected`);
        }
        catalog.uninstall();
        lake.close();
      }),
    120_000,
  );
});
