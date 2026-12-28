/// <reference types="vite/client" />
import { openhawkWorker } from "../src/server.ts";
import { everyAppIdentity } from "../src/stacks/everyapp/identity.ts";
import { standInEventQuery, standInLake } from "./lake.ts";

declare global {
  interface ImportMetaEnv {
    readonly LAKE_STAND_IN_URL: string;
  }
}

const eventQuery = standInEventQuery(import.meta.env.LAKE_STAND_IN_URL);
const worker = openhawkWorker(
  standInLake(import.meta.env.LAKE_STAND_IN_URL),
  everyAppIdentity(eventQuery),
  eventQuery,
);
export default worker.entry;
export const { BasinFold } = worker;
