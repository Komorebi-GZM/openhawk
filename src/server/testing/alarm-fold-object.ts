import { DurableObject } from "cloudflare:workers";

import { overlapGuard } from "../storage/fold-pacing.ts";
import { FoldResult } from "../storage/fold-runner.ts";

const WAKE_EVERY_MS = 2000;
const WAKE_AFTER_FAILURE_MS = 60_000;

interface AlarmFolds<Bindings> {
  readonly onTick: (env: Bindings) => Promise<FoldResult>;
  readonly onWake: (env: Bindings) => Promise<FoldResult>;
}

export const alarmFoldObject = <Bindings>(folds: AlarmFolds<Bindings>) =>
  class BasinFold extends DurableObject<Bindings> {
    readonly #guard = overlapGuard();
    #nextAt = 0;

    public tick(): Promise<FoldResult> {
      return this.#guard(() => folds.onTick(this.env));
    }

    public wake(): Promise<void> {
      const { storage } = this.ctx;
      return storage
        .getAlarm()
        .then((alarm) =>
          alarm === null
            ? storage.setAlarm(Math.max(Date.now(), this.#nextAt))
            : undefined,
        );
    }

    public override alarm(): Promise<void> {
      this.#nextAt = Date.now() + WAKE_EVERY_MS;
      return this.#guard(() => folds.onWake(this.env)).then((result) => {
        if (FoldResult.$is("Failed")(result)) {
          this.#nextAt = Date.now() + WAKE_AFTER_FAILURE_MS;
        }
        return FoldResult.$is("Overlapped")(result) ? this.wake() : undefined;
      });
    }
  };
