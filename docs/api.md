# OpenHawk API

OpenHawk's API uses the same paths as PostHog's API. Use [PostHog's API reference](https://posthog.com/docs/api) for the features that OpenHawk supports. OpenHawk's OpenAPI spec is at `/api/schema/?format=json`.

## Keys

| Prefix | What it is            | Where you use it                           |
| ------ | --------------------- | ------------------------------------------ |
| `phc_` | Project token, public | `posthog.init` in your app                 |
| `phx_` | Personal API key      | Scripts and tools that call OpenHawk's API |

Create a personal API key in **Settings → Personal API keys**. Give it only the scopes that it needs. OpenHawk shows it one time only.

Send your key in the `Authorization` header. If you put it in the URL, it also appears in the `next` and `previous` links.

A coding agent doesn't need a key. [Connect it to OpenHawk](ai-clients.md) instead.

## Query with SQL

HawkQL is the SQL you use to query OpenHawk. It works like PostHog's HogQL, but [some things are different](#differences-from-posthog). Create an API key with the `query:read` scope. Your project ID is the number after `/project/` in OpenHawk's address. Then run:

```bash
curl -X POST https://openhawk.apps.yourcompany.com/api/projects/<your project ID>/query/ \
  -H "Authorization: Bearer <your API key>" \
  -H "Content-Type: application/json" \
  -d '{"query": {"kind": "HogQLQuery", "query": "SELECT event, count() AS total FROM events WHERE timestamp > now() - INTERVAL 7 DAY GROUP BY event ORDER BY total DESC LIMIT 10"}}'
```

This query gives the 10 most frequent events of the last 7 days.

## Differences from PostHog

- **Not in OpenHawk:** feature flags, experiments, surveys, cohorts, actions, funnels, retention, heatmaps, logs, OpenTelemetry, early access features, product tours and cookieless events. To keep using PostHog's flags, [forward to PostHog](how-to-incrementally-migrate.md).
- **Chart numbers:** The insights and dashboards endpoints return each chart's query. Send its `source` to `/query/` to get the numbers.
- **People and groups in SQL:** Group events by `person_id` or `$group_0`. For a person's or group's properties, use the persons and groups endpoints.
- **SQL:** HawkQL doesn't have every HogQL function.

## Deleting people

Use a key with **Person** set to **Write**:

```bash
curl -X POST https://openhawk.apps.yourcompany.com/api/projects/<your project ID>/persons/bulk_delete/ \
  -H "Authorization: Bearer <your API key>" \
  -H "Content-Type: application/json" \
  -d '{"distinct_ids": ["user-1"], "delete_events": true, "delete_recordings": true}'
```

Without `delete_events` and `delete_recordings`, their events and recordings stay. Deleted data is hidden at once and erased from storage, usually within 16 days.

[Some data stays](maintenance.md#what-stays-after-you-delete-a-person), such as distinct IDs, which can be email addresses.
