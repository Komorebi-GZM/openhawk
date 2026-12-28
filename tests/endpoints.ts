export const OPENHAWK_PORT = 8797;
export const LAKE_STAND_IN_PORT = 8798;
export const POSTGRES_GATE_PORT = 8796;
export const POSTGRES_GATE_CONTROL_PORT = 8795;
export const LAKE_GATE_PORT = 8794;
export const POSTGRES_GATE_URL = `http://127.0.0.1:${String(POSTGRES_GATE_CONTROL_PORT)}`;
export const LAKE_STAND_IN_URL = `http://127.0.0.1:${String(LAKE_STAND_IN_PORT)}`;
export const OPENHAWK_URL = `http://openhawk.localhost:${String(OPENHAWK_PORT)}`;
export const LAKE_GATE_URL = `http://127.0.0.1:${String(LAKE_GATE_PORT)}`;
export const WORKER_LOG = new URL(
  `../.cloudflare/e2e-worker-${String(OPENHAWK_PORT)}.log`,
  import.meta.url,
);
