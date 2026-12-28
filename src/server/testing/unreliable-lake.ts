import { Effect } from "effect";

import { LakeTableError } from "../../cloud/lake/iceberg.ts";
import type { EventLake } from "../storage/event-files.ts";

export type Fault = "commit" | "manifest" | "upload";

const down = new LakeTableError({ message: "storage is down" });

export const unreliable = (lake: EventLake) => {
  let next: Fault | undefined;
  const failsAt = (place: Fault) => {
    const fails = next === place;
    next = fails ? undefined : next;
    return fails;
  };
  const reliable: EventLake = {
    ...lake,
    resolver: {
      ...lake.resolver,
      writer: (path) => {
        const { writer } = lake.resolver;
        if (
          writer === undefined ||
          (path.endsWith("-added.avro") && failsAt("manifest"))
        ) {
          throw down;
        }
        return writer(path);
      },
    },
    commit: (staged) =>
      Effect.suspend(() =>
        failsAt("commit") ? Effect.fail(down) : lake.commit(staged),
      ),
    upload: (path) =>
      Effect.map(lake.upload(path), (upload) => ({
        ...upload,
        complete: Effect.andThen(
          upload.complete,
          Effect.suspend(() =>
            failsAt("upload") ? Effect.fail(down) : Effect.void,
          ),
        ),
      })),
  };
  return {
    lake: reliable,
    failNext: (place: Fault) => {
      next = place;
    },
  };
};
