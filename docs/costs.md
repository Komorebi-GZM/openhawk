# How we calculated the costs

OpenHawk costs less because it keeps your events in low-cost storage, not in a database that's always running.

Prices include 10 recordings and 1 error for every 1,000 events. PostHog prices are for PostHog Cloud. OpenHawk prices are estimates of what you'd pay to host it yourself. We checked all prices in December 2026.

| Events a month | Database          | OpenHawk | PostHog, identified events | Cheaper by | PostHog, anonymous events |
| -------------- | ----------------- | -------- | -------------------------- | ---------- | ------------------------- |
| 1 million      | D1                | $5       | $25                        | 5x         | $25                       |
| 5 million      | D1                | $14      | $733                       | 52x        | $325                      |
| 10 million     | PlanetScale PS-20 | $49      | $1,353                     | 27x        | $597                      |
| 25 million     | PlanetScale PS-20 | $98      | $2,798                     | 28x        | $1,333                    |
| 50 million     | PlanetScale PS-40 | $195     | $4,860                     | 24x        | $2,496                    |

[PlanetScale](self-hosting-with-planetscale.md) prices are for a single node. For production, we recommend 3 nodes.

- Each person in a team of 5 opens the default dashboard 10 times each workday.
- The costs are estimates from our lab measurements, with 12 months of stored events. They include the $5 Workers Paid plan.
- At 5 million events, OpenHawk could cost from $11 to $17. It depends on how often you open dashboards and how Cloudflare bills Pipelines.
- On PostHog, every event pays the [Product analytics price](https://posthog.com/pricing). An event with a person profile also pays the Identified events add-on.
