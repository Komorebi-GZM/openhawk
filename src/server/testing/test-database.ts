import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Layer, Redacted } from "effect";

const TEST_MARK = /(?:^|[._-])test(?:[._-]|$)/u;

export const isTestDatabase = (url: URL): boolean =>
  TEST_MARK.test(url.pathname.slice(1)) || TEST_MARK.test(url.hostname);

export const testDatabaseUrl = Effect.gen(function* readTestDatabaseUrl() {
  const url = yield* Config.Redacted("TEST_DATABASE_URL");
  const parsed = new URL(Redacted.value(url));
  if (!isTestDatabase(parsed)) {
    return yield* Effect.die(
      new Error(
        `Refusing to run the database tests: TEST_DATABASE_URL names "${parsed.pathname.slice(1)}", and neither it nor its host is marked "test".`,
      ),
    );
  }
  return url;
});

export const testDatabaseLayer = (maxConnections: number) =>
  Layer.unwrap(
    Effect.map(testDatabaseUrl, (url) =>
      PgClient.layer({ url, maxConnections }),
    ),
  );

const DEPLOYER = "openhawk_test_deployer";
const DEPLOYER_PASSWORD = "openhawk-test-deployer";

/** @public */
export const DEPLOYER_SETUP = [
  `do $$ begin
    if not exists (select from pg_roles where rolname = '${DEPLOYER}') then
      create role ${DEPLOYER} login createrole bypassrls password '${DEPLOYER_PASSWORD}';
    end if;
  end $$`,
  `grant pg_read_all_data, pg_write_all_data to ${DEPLOYER}`,
  `do $$ declare t text; begin
    for t in select tablename from pg_tables
      where schemaname = 'public' and tableowner <> '${DEPLOYER}' loop
      execute format('alter table public.%I owner to ${DEPLOYER}', t);
    end loop;
  end $$`,
  `do $$ declare r record; begin
    for r in select p.oid::regprocedure as signature, p.prokind from pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proowner <> '${DEPLOYER}'::regrole loop
      execute format('alter %s %s owner to ${DEPLOYER}',
        case r.prokind when 'a' then 'aggregate' else 'routine' end, r.signature);
    end loop;
  end $$`,
];
