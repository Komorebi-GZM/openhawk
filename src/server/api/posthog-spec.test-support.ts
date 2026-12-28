const PROJECTS = "/api/projects/{project_id}";
const ORGANIZATIONS = "/api/organizations";
const ORGANIZATION_PROJECTS = `${ORGANIZATIONS}/{organization_id}/projects/*`;

export const ALLOWED: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ["dashboards", "insights"].flatMap((resource) =>
      ["path:*", "query:*", "body*", "response*"].map((key) => [
        `* ${PROJECTS}/${resource}/* ${key}`,
        "The web UI's own subset: only the operation is compared.",
      ]),
    ),
  ),
  "* * response.next": "OpenHawk always sends next, as null on the last page.",
  "* * response.previous":
    "OpenHawk always sends previous, as null on the first page.",
  [`* ${PROJECTS}/persons/* query:format`]:
    "OpenHawk answers JSON only, so format=csv is refused.",
  [`GET ${PROJECTS}/persons/ query:properties[]*`]:
    "OpenHawk filters by person properties only.",
  [`GET ${PROJECTS}/persons/ response.results`]:
    "OpenHawk always sends results.",
  [`GET ${PROJECTS}/persons/ response.results[].id`]:
    "The list sends the person's UUID as id; PostHog's spec says an integer.",
  [`GET ${PROJECTS}/persons/ response.results[].type`]:
    "PostHog's live list sends type; its spec leaves it out.",
  [`GET ${PROJECTS}/persons/ response.results[].is_identified`]:
    "PostHog's live list sends is_identified; its spec leaves it out.",
  [`GET ${PROJECTS}/persons/ response.results[].matched_recordings`]:
    "PostHog's live list sends matched_recordings; its spec leaves it out.",
  [`GET ${PROJECTS}/persons/ response.results[].value_at_data_point`]:
    "PostHog's live list sends value_at_data_point; its spec leaves it out.",
  [`GET ${PROJECTS}/persons/* response*properties`]:
    "OpenHawk always sends a person's properties.",
  [`POST ${PROJECTS}/persons/bulk_delete/ response.deletion_errors*`]:
    "OpenHawk always sends deletion_errors, as an empty list.",
  [`GET ${PROJECTS}/persons/deletion_status/ response.count`]:
    "OpenHawk always sends count.",
  [`GET ${PROJECTS}/persons/deletion_status/ response.results`]:
    "OpenHawk always sends results.",
  [`GET ${PROJECTS}/groups/ response*`]:
    "The list sends a cursor page; PostHog's spec says a bare list.",
  [`GET ${PROJECTS}/groups_types/ response[].name_*`]:
    "OpenHawk always sends a group type's names.",
  ...Object.fromEntries(
    ["id", "name", "created_at"].map((field) => [
      `GET ${PROJECTS}/session_recordings/* response*.person.${field}`,
      "A recording whose person isn't stored sends null here.",
    ]),
  ),
  [`GET ${PROJECTS}/events/ query:distinct_id`]:
    "PostHog's spec says an integer; its view takes any distinct ID.",
  [`GET ${PROJECTS}/events/ query:format`]:
    "OpenHawk answers JSON only, so format=csv is refused.",
  ...Object.fromEntries(
    ["properties", "select", "where"].map((name) => [
      `GET ${PROJECTS}/events/ query:${name}*`,
      "OpenHawk can't filter events this way yet, so it refuses the parameter.",
    ]),
  ),
  [`GET ${PROJECTS}/events/ response.results[].elements[].event`]:
    "PostHog's live list sends event as null; its spec says a string.",
  [`GET ${PROJECTS}/events/ response.results`]:
    "OpenHawk always sends results.",
  ...Object.fromEntries(
    ["events", "filter_test_accounts", "order", "order_direction"].map(
      (name) => [
        `GET ${PROJECTS}/session_recordings/ query:${name}`,
        "OpenHawk takes this parameter, but its document leaves it out.",
      ],
    ),
  ),
  ...Object.fromEntries(
    ["actions", "console_log_filters"].map((name) => [
      `GET ${PROJECTS}/session_recordings/ query:${name}`,
      "OpenHawk can't filter recordings this way yet, so it refuses the parameter.",
    ]),
  ),
  ...Object.fromEntries(
    ["distinct_ids", "filter_session_ids_by_date", "session_recording_id"].map(
      (name) => [
        `GET ${PROJECTS}/session_recordings/ query:${name}`,
        "PostHog's list takes this parameter, but its types leave it out.",
      ],
    ),
  ),
  [`* ${ORGANIZATIONS}/* *timezone`]:
    "OpenHawk lists the time zones it takes; PostHog's types say any text.",
  [`* ${PROJECTS}/error_tracking/issues/* *external_issues[]*`]:
    "OpenHawk has no issue tracker integrations.",
  [`* ${PROJECTS}/error_tracking/issues/* *tags[].color`]:
    "OpenHawk has no issue tags, so it leaves a tag's colors open.",
  ...Object.fromEntries(
    [
      "issues/ body.assignee*",
      "issues/ body.filterGroup*",
      "issues/ body.personId",
      "issues/ body.release",
      "issues/ body.user",
      "issues/ body.volumeResolution",
      "issue/ body.includeBreakdown",
      "issue/ body.includeSparkline",
      "issue/ body.volumeResolution",
    ].map((option) => [
      `POST ${PROJECTS}/error_tracking/query/${option}`,
      "OpenHawk doesn't support this option yet, so it refuses it.",
    ]),
  ),
  [`POST ${PROJECTS}/error_tracking/query/* response*`]:
    "OpenHawk always sends some fields PostHog marks optional, and leaves out those it can't fill.",
  [`GET ${PROJECTS}/error_tracking/releases/hash/{hash_id}/ response*`]:
    "PostHog's spec gives no body; OpenHawk documents the release it sends.",
  [`POST ${PROJECTS}/error_tracking/symbol_sets/bulk_finish_upload/ response*`]:
    "PostHog's spec gives no body; OpenHawk documents the body it sends.",
  [`GET ${ORGANIZATIONS}/* response*.id`]:
    "OpenHawk's organization id is not a UUID.",
  [`GET ${ORGANIZATIONS}/* response*.logo_media_id`]:
    "OpenHawk always sends logo_media_id, as null.",
  [`GET ${ORGANIZATIONS}/* response*.membership_level`]:
    "A key with no membership gets null.",
  [`GET ${ORGANIZATIONS}/* response*.teams[].organization`]:
    "OpenHawk's organization id is not a UUID.",
  [`GET ${ORGANIZATIONS}/* response*.projects[]*`]:
    "PostHog's spec leaves the projects' fields untyped.",
  [`GET ${ORGANIZATIONS}/* response*.member_notice.action*`]:
    "OpenHawk sends no member notice.",
  [`* ${ORGANIZATIONS}/{organization_id}/projects/{id}/ body.api_token`]:
    "OpenHawk lets a project take its PostHog project token; PostHog's api_token is read-only.",
  [`* ${ORGANIZATION_PROJECTS} response*.organization`]:
    "OpenHawk's organization id is not a UUID.",
  [`* ${ORGANIZATION_PROJECTS} response*.effective_membership_level`]:
    "A key with no membership gets null.",
  [`* ${ORGANIZATION_PROJECTS} *.product_intents[]*`]:
    "OpenHawk has no product intents, so the list is always empty.",
};
