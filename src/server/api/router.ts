import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { WebCryptoLayer } from "../lib/crypto.ts";
import {
  ACCOUNT_HEADS,
  ACCOUNT_REFUSALS,
  AccountLive,
  PersonalApiKeysLive,
  ProjectAdminLive,
} from "./account-routes.ts";
import {
  changeDashboardAnswer,
  createDashboardAnswer,
  getDashboardAnswer,
  listDashboardsAnswer,
} from "./dashboards.ts";
import { OpenHawkApi } from "./definition.ts";
import { ApiEnvelopeLive, enveloped } from "./envelope-live.ts";
import { Interruptible } from "./envelope.ts";
import { notFound } from "./errors.ts";
import { listEventsAnswer } from "./events.ts";
import {
  findGroupAnswer,
  listGroupsAnswer,
  listGroupTypesAnswer,
} from "./groups.ts";
import {
  changeInsightAnswer,
  createInsightAnswer,
  getInsightAnswer,
  listInsightsAnswer,
} from "./insights.ts";
import { queryIssueAnswer, queryIssuesAnswer } from "./issue-queries.ts";
import {
  getIssueAnswer,
  issueExistsAnswer,
  listIssuesAnswer,
  updateIssueAnswer,
} from "./issues.ts";
import { JsonBodyLive } from "./json-body.ts";
import { otherMethods } from "./other-methods.ts";
import { deletionStatusAnswer } from "./person-deletion-status.ts";
import {
  bulkDeletePersonsAnswer,
  deletePersonAnswer,
  getPersonAnswer,
  listPersonsAnswer,
} from "./persons-routes.ts";
import { processingAnswer } from "./processing.ts";
import { inProject, ProjectAccessLive } from "./project-access.ts";
import { queryAnswer } from "./query.ts";
import {
  deleteRecordingAnswer,
  getRecordingAnswer,
  listRecordingsAnswer,
  snapshotsAnswer,
} from "./recordings.ts";
import {
  createReleaseAnswer,
  getReleaseAnswer,
  getReleaseByHashAnswer,
  listReleasesAnswer,
} from "./releases.ts";
import { openApiAnswer } from "./schema.ts";
import { KEY_SCHEME, PersonalApiKey } from "./security.ts";
import {
  checkSymbolSets,
  finishSymbolSets,
  startSymbolSets,
} from "./symbol-sets.ts";
import { uploadSymbolSet } from "./symbol-upload.ts";

const writes = { uninterruptible: true } as const;

const ProjectsLive = HttpApiBuilder.group(OpenHawkApi, "projects", (handlers) =>
  handlers
    .handle("query", inProject(queryAnswer), writes)
    .handle("listPersons", inProject(listPersonsAnswer), writes)
    .handleRaw("bulkDeletePersons", inProject(bulkDeletePersonsAnswer), writes)
    .handle("personDeletionStatus", inProject(deletionStatusAnswer), writes)
    .handle("getPerson", inProject(getPersonAnswer), writes)
    .handle("deletePerson", inProject(deletePersonAnswer), writes)
    .handle("listEvents", inProject(listEventsAnswer), writes)
    .handle("listGroupTypes", inProject(listGroupTypesAnswer), writes)
    .handle("listGroups", inProject(listGroupsAnswer), writes)
    .handle("findGroup", inProject(findGroupAnswer), writes)
    .handle("listIssues", inProject(listIssuesAnswer), writes)
    .handle("queryIssues", inProject(queryIssuesAnswer), writes)
    .handle("queryIssue", inProject(queryIssueAnswer), writes)
    .handle("getIssue", inProject(getIssueAnswer), writes)
    .handleRaw("updateIssue", inProject(updateIssueAnswer), writes)
    .handleRaw("replaceIssue", inProject(updateIssueAnswer), writes)
    .handle("issueExists", inProject(issueExistsAnswer), writes)
    .handle("listReleases", inProject(listReleasesAnswer), writes)
    .handleRaw("createRelease", inProject(createReleaseAnswer), writes)
    .handle("getRelease", inProject(getReleaseAnswer), writes)
    .handle("getReleaseByHash", inProject(getReleaseByHashAnswer), writes)
    .handleRaw("checkSymbolSets", inProject(checkSymbolSets), writes)
    .handleRaw("startSymbolSets", inProject(startSymbolSets), writes)
    .handleRaw("finishSymbolSets", inProject(finishSymbolSets), writes)
    .handleRaw("uploadSymbolSet", uploadSymbolSet, writes)
    .handle("listRecordings", inProject(listRecordingsAnswer), writes)
    .handle("getRecording", inProject(getRecordingAnswer), writes)
    .handle("deleteRecording", inProject(deleteRecordingAnswer), writes)
    .handle("getRecordingSnapshots", inProject(snapshotsAnswer), writes)
    .handle("getProcessing", inProject(processingAnswer), writes),
);

const DashboardsLive = HttpApiBuilder.group(
  OpenHawkApi,
  "dashboards",
  (handlers) =>
    handlers
      .handle("listDashboards", inProject(listDashboardsAnswer), writes)
      .handle("createDashboard", inProject(createDashboardAnswer), writes)
      .handle("getDashboard", inProject(getDashboardAnswer), writes)
      .handle("updateDashboard", inProject(changeDashboardAnswer), writes)
      .handle("replaceDashboard", inProject(changeDashboardAnswer), writes)
      .handle("listInsights", inProject(listInsightsAnswer), writes)
      .handle("createInsight", inProject(createInsightAnswer), writes)
      .handle("getInsight", inProject(getInsightAnswer), writes)
      .handle("updateInsight", inProject(changeInsightAnswer), writes)
      .handle("replaceInsight", inProject(changeInsightAnswer), writes),
);

const SchemaLive = HttpApiBuilder.group(OpenHawkApi, "schema", (handlers) =>
  handlers
    .handle("getSchema", openApiAnswer)
    .handle("headSchema", openApiAnswer),
);

const PersonalApiKeyLive = Layer.succeed(PersonalApiKey, {
  [KEY_SCHEME]: (effect) => effect,
});

const endpointNotFound = enveloped(Context.make(Interruptible, true))(
  Effect.fail(notFound("Endpoint not found.")),
);

const NotFoundRoutes = HttpRouter.addAll([
  ...otherMethods(ACCOUNT_REFUSALS, ACCOUNT_HEADS),
  HttpRouter.route("*", "/api/*", endpointNotFound, { uninterruptible: true }),
]);

export const ApiRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(OpenHawkApi),
  NotFoundRoutes,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectsLive,
      DashboardsLive,
      PersonalApiKeysLive,
      ProjectAdminLive,
      AccountLive,
      SchemaLive,
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      PersonalApiKeyLive,
      JsonBodyLive,
      ProjectAccessLive,
      ApiEnvelopeLive,
    ),
  ),
  Layer.provide(HttpServer.layerServices),
  HttpRouter.provideRequest(WebCryptoLayer),
);
