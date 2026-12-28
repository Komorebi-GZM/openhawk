/// <reference types="vite/client" />
import { answeringD1 } from "../../dev/d1-over-http.ts";
import { standInEventQuery, standInLake } from "../../dev/lake.ts";
import { openhawkWorker } from "../../src/server.ts";
import { everyAppIdentity } from "../../src/stacks/everyapp/identity.ts";
import { accessIdentity } from "../../src/stacks/standalone/identity.ts";
import { EVERYAPP_MODE_HOST } from "./endpoints.ts";

const lake = standInLake(import.meta.env.LAKE_STAND_IN_URL);
const eventQuery = standInEventQuery(import.meta.env.LAKE_STAND_IN_URL);
const standalone = openhawkWorker(lake, accessIdentity(eventQuery), eventQuery);
const everyApp = openhawkWorker(lake, everyAppIdentity(eventQuery), eventQuery);

const entry: ExportedHandler<Env> = {
  ...standalone.entry,
  fetch: (request, env, ctx) => {
    const { entry: mode } =
      new URL(request.url).hostname === EVERYAPP_MODE_HOST
        ? everyApp
        : standalone;
    if (mode.fetch === undefined) {
      throw new Error("The Worker has no fetch handler.");
    }
    return mode.fetch(request, env, ctx);
  },
};
export default answeringD1(entry);
export const { BasinFold: BasinFoldOnD1 } = standalone;
