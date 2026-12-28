import { Config } from "effect";

export const D1_PATH = "/__d1";

export const D1State = Config.String("DEV_D1_STATE").pipe(
  Config.withDefault(".cloudflare/state"),
);
