import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { MOST_PROPERTY_TYPES } from "./notes.ts";

export const newTypes = (list: string): readonly SQL[] => [
  sql`with new as materialized (
      select j.value ->> 0 as project_id, j.value ->> 1 as name,
        j.value ->> 2 as type, j.value ->> 3 as first_received_at,
        j.key as sent
      from json_each(${list}) j
      where not exists (select 1 from property_types t
        where t.project_id = j.value ->> 0 and t.name = j.value ->> 1)
    ), room as materialized (
      select n.project_id, ${MOST_PROPERTY_TYPES} - (
        select count(*) from property_types t
        where t.project_id = n.project_id) as spare
      from (select distinct project_id from new) n
    )
    insert into property_types (project_id, name, type, first_received_at)
    select n.project_id, n.name, n.type, n.first_received_at
    from (select *, row_number() over (
        partition by project_id order by sent) as place from new) n
      join room r on r.project_id = n.project_id and n.place <= r.spare
      join projects p on p.id = n.project_id and p.deleting_at is null
    where true
    on conflict (project_id, name) do nothing`,
];
