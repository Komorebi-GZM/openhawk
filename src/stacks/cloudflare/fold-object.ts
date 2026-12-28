import { DurableObject } from "cloudflare:workers";
import { Effect, Semaphore } from "effect";

import type { CommandReply } from "../../fold/fold-stub.ts";
import type { FoldCommand } from "../../fold/fold.ts";
import type { EraseReply } from "../../server/storage/event-eraser.ts";
import { storedAttempts } from "../../server/storage/fold-attempts.ts";
import type { FoldAttempts } from "../../server/storage/fold-attempts.ts";
import { overlapGuard, pacedWake } from "../../server/storage/fold-pacing.ts";
import type { FoldResult } from "../../server/storage/fold-runner.ts";
import { singleRun } from "../../server/storage/single-run.ts";
import type { RunEnded, RunResult } from "../../server/storage/single-run.ts";

export interface Folds<Bindings> {
  readonly onTick: (
    env: Bindings,
    section: Semaphore.Semaphore,
    attempts: FoldAttempts["Service"],
  ) => Promise<FoldResult>;
  readonly onWake: (
    env: Bindings,
    section: Semaphore.Semaphore,
    attempts: FoldAttempts["Service"],
  ) => Promise<FoldResult>;
  readonly onApply: (
    env: Bindings,
    section: Semaphore.Semaphore,
    command: FoldCommand,
  ) => Promise<CommandReply>;
  readonly onHousekeep: (
    env: Bindings,
    at: Date,
    stillRunning: Effect.Effect<void, RunEnded>,
  ) => Effect.Effect<void, unknown>;
  readonly onErase: (env: Bindings) => Promise<EraseReply>;
}

export const foldObject = <Bindings>(folds: Folds<Bindings>) =>
  class BasinFold extends DurableObject<Bindings> {
    readonly #guard = overlapGuard();
    readonly #section = Semaphore.makeUnsafe(1);
    readonly #attempts = storedAttempts(this.ctx.storage);
    #erasing = false;
    readonly #wake = pacedWake(
      Effect.promise(() =>
        this.#guard(() =>
          folds.onWake(this.env, this.#section, this.#attempts),
        ),
      ),
    );

    readonly #housekeeping = singleRun(
      Effect.promise(() =>
        this.ctx.storage
          .put("housekeeping", Date.now())
          .then(() => this.ctx.storage.sync()),
      ),
    );

    public tick(): Promise<FoldResult> {
      return this.#guard(() =>
        folds.onTick(this.env, this.#section, this.#attempts),
      );
    }

    public apply(command: FoldCommand): Promise<CommandReply> {
      return folds.onApply(this.env, this.#section, command);
    }

    public housekeep(at: Date): Promise<RunResult> {
      const run = Effect.runPromise(
        this.#housekeeping((stillRunning) =>
          folds.onHousekeep(this.env, at, stillRunning),
        ),
      );
      this.ctx.waitUntil(Promise.allSettled([run]));
      return run;
    }

    public erase(): Promise<EraseReply> {
      if (this.#erasing) {
        return Promise.resolve("busy");
      }
      this.#erasing = true;
      return folds.onErase(this.env).finally(() => {
        this.#erasing = false;
      });
    }

    public wake(): void {
      this.ctx.waitUntil(Effect.runPromise(this.#wake));
    }
  };
