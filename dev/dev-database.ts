import { everyAppWorker } from "@every-app/sdk/cloudflare";
import { Config } from "effect";

import manifest, { manifests } from "../everyapp.config.ts";

export const DevDatabase = Config.Literals(
  ["d1", "postgres"],
  "DEV_DATABASE",
).pipe(Config.withDefault(manifest.database.provider));

export const devWorker = (provider: keyof typeof manifests) => {
  const { env, exports } = everyAppWorker({
    manifest: manifests[provider],
    entrypoint: "",
    ctx: { mode: "development" },
  });
  return { env, exports };
};
