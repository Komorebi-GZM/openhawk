import { defineTools } from "@every-app/sdk/server";

import { dashboardTools } from "./dashboards.ts";
import { errorTools } from "./errors.ts";
import { insightTools } from "./insights.ts";
import { personTools } from "./persons.ts";
import { projectTools } from "./projects.ts";
import { replayTools } from "./replay.ts";
import type { ToolResources } from "./run.ts";
import { toolBuilder } from "./run.ts";
import { sqlTools } from "./sql.ts";

export const toolDefinitions = (resources: ToolResources) => {
  const tool = toolBuilder(resources);
  return {
    ...projectTools(tool),
    ...personTools(tool),
    ...errorTools(tool),
    ...replayTools(tool),
    ...dashboardTools(tool),
    ...insightTools(tool),
    ...sqlTools(tool),
  };
};

export const TOOL_INSTRUCTIONS =
  "These tools match PostHog's MCP tools, with underscores where PostHog's names have hyphens: persons-list is persons_list. " +
  "There is no active project to switch. When you can open more than one project, pass project_id, from projects_get, to every tool that takes it. " +
  "Use the dedicated tools for people, groups, error issues, recordings, dashboards and insights. You cannot join these to events. " +
  "Use execute_sql for one read-only HawkQL SELECT over the project's events. HawkQL is SQL for your events. It supports part of PostHog's HogQL. Read the execute_sql description for its columns and functions. " +
  "Give every read of events a timestamp range. " +
  "For example, SELECT event, count() AS total FROM events WHERE timestamp > now() - INTERVAL 7 DAY GROUP BY event ORDER BY total DESC LIMIT 10. " +
  "Recent arrivals can be missing.";

export const makeTools = (resources: ToolResources) =>
  defineTools(toolDefinitions(resources), { instructions: TOOL_INSTRUCTIONS });
