import type { IdentityBuild } from "../../identity-log/identity-log.ts";

export interface ArmPin {
  readonly from?: number;
  readonly through: number;
  readonly rows: number;
  readonly checksum: number;
  readonly sentinels: number;
}
export interface DualPlan {
  readonly projectId: number;
  readonly buildId: string;
  readonly base: ArmPin;
  readonly delta?: ArmPin;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const checkArm = (arm: ArmPin) => {
  if (
    ![arm.from ?? 0, arm.through, arm.rows, arm.checksum, arm.sentinels].every(
      (value) => Number.isSafeInteger(value),
    ) ||
    (arm.from ?? 0) < 0 ||
    arm.through < (arm.from ?? 0) ||
    arm.rows < 0 ||
    arm.sentinels < 0
  ) {
    throw new Error("Invalid identity arm pin");
  }
};

export const dualPlan = (
  projectId: number,
  build: Pick<IdentityBuild, "id" | "batch" | "rows" | "checksum" | "base">,
): DualPlan => {
  if (
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    !UUID.test(build.id)
  ) {
    throw new Error("Invalid identity build pin");
  }
  const base =
    build.batch === 0
      ? { rows: build.rows, checksum: build.checksum }
      : build.base;
  if (base === undefined) {
    throw new Error("Missing identity base totals");
  }
  return {
    projectId,
    buildId: build.id,
    base: {
      through: 0,
      rows: base.rows,
      checksum: base.checksum,
      sentinels: 1,
    },
    ...(build.batch === 0
      ? {}
      : {
          delta: {
            from: 1,
            through: build.batch,
            rows: build.rows - base.rows,
            checksum: build.checksum - base.checksum,
            sentinels: build.batch,
          },
        }),
  };
};
