import { Context, Data, Effect, Option } from "effect";

export type Role = "owner" | "admin" | "member";

export interface Member {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
}

export class MembersUnavailable extends Data.TaggedError("MembersUnavailable")<{
  readonly cause: unknown;
}> {}

export class Members extends Context.Service<
  Members,
  {
    readonly member: (
      userId: string,
    ) => Effect.Effect<Option.Option<Member>, MembersUnavailable>;
    readonly count: Effect.Effect<number, MembersUnavailable>;
  }
>()("openhawk/Members") {}

export const requestMembers = (
  fetchList: Effect.Effect<readonly Member[], MembersUnavailable>,
): Members["Service"] => {
  let listed: ReadonlyMap<string, Member> | undefined;
  const members = Effect.suspend(() =>
    listed === undefined
      ? Effect.map(fetchList, (list) => {
          listed = new Map(list.map((member) => [member.id, member]));
          return listed;
        })
      : Effect.succeed(listed),
  );
  return {
    member: (userId) =>
      Effect.map(members, (each) => Option.fromUndefinedOr(each.get(userId))),
    count: Effect.map(members, (each) => each.size),
  };
};
