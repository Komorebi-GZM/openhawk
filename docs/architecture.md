# How OpenHawk works

OpenHawk runs in your own Cloudflare account. It keeps your events in a data lake in R2, and its app data in a database.

<img width="100%" alt="OpenHawk's architecture, from the PostHog SDKs to the data lake, the database and your charts" src="images/architecture.svg" />

## From the SDK to a chart

1. The PostHog SDK sends an event to your OpenHawk address. The EveryApp Gateway passes it to the OpenHawk Worker. Without EveryApp, it goes straight to the Worker.
2. The Worker checks the project token and sends the event to Cloudflare Pipelines, which writes it to the data lake about once a minute.
3. Every minute, the processing Durable Object reads the new events from the data lake and updates people, groups, error issues, hourly totals and the recording list in the database.
4. When you open a chart, the Worker reads the data lake with R2 SQL. Simple event counts, like events per day, usually come from the hourly totals in the database.

## What is stored where

| Place               | What it has                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| The data lake in R2 | Your events, the details of each recording, and a copy of which IDs belong to which person        |
| Files in R2         | Your session recordings and source maps                                                           |
| The database        | Your projects, API keys and dashboards, and everything that the processing Durable Object updates |

The database is Cloudflare D1, or [PlanetScale Postgres](self-hosting-with-planetscale.md).

## Housekeeping

Every 15 minutes, another Durable Object deletes expired recordings, unused source maps, old event IDs, and what is left of deleted projects.

About once a week, one of those runs also erases events older than 7 years, the events of deleted projects, and those of people deleted together with their events. It doesn't delete any other events.
