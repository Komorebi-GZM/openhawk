import { Schema } from "effect";

export const PageInput = {
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description:
        "Number of results to return per page (max 1000). Defaults to 100.",
    }),
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "The initial index from which to return the results.",
    }),
  ),
};

export const IncludeDashboards = {
  include_dashboards: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Accepted as in PostHog. It changes nothing: insight tools always return `dashboards`, and dashboard tools never do.",
    }),
  ),
};

interface Named {
  readonly name?: string | null;
  readonly description?: string | null;
}

export const orEmpty = <Body extends Named>({
  name,
  description,
  ...rest
}: Body) => ({
  ...rest,
  ...(name === undefined ? {} : { name: name ?? "" }),
  ...(description === undefined ? {} : { description: description ?? "" }),
});
