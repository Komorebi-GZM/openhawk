import { Effect } from "effect";

import { portableSql } from "./databases.ts";

export const updatedByNewerVersion = Effect.acquireRelease(
  portableSql("create table openhawk_deletion_level (level integer not null)"),
  () => portableSql("drop table openhawk_deletion_level"),
);
