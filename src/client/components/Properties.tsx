import type { ReactNode } from "react";

import { propertyRows } from "@/client/api/persons";
import { Panel } from "@/client/components/optic";
import { cellText } from "@/client/components/table/DataTable";
import { propertyLabel } from "@/client/lib/property-text";

const Property = ({
  name,
  children,
}: {
  readonly name: string;
  readonly children: ReactNode;
}) => (
  <div className="col-span-full grid grid-cols-subgrid gap-x-6 py-2">
    <dt className="wrap-anywhere text-(--o-ink-2)" title={name}>
      {propertyLabel(name)}
    </dt>
    <dd className="m-0 min-w-0 wrap-anywhere">{children}</dd>
  </div>
);

export const Properties = ({
  properties,
  distinctIds,
}: {
  readonly properties: Readonly<Record<string, unknown>>;
  readonly distinctIds: readonly string[];
}) => (
  <Panel open>
    <dl
      className="mx-(--o-pad) my-0 grid grid-cols-[minmax(0,14rem)_minmax(50%,1fr)] [&>div+div]:shadow-[inset_0_1px_0_var(--oh-row-line)]"
      aria-label="Properties"
    >
      <Property
        name={distinctIds.length === 1 ? "Distinct ID" : "Distinct IDs"}
      >
        {distinctIds.map((id) => (
          <div key={id}>{id}</div>
        ))}
      </Property>
      {propertyRows(properties).map(([key, value]) => (
        <Property key={key} name={key}>
          {cellText(value)}
        </Property>
      ))}
    </dl>
  </Panel>
);
