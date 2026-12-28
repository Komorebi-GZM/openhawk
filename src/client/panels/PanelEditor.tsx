import { CheckIcon } from "@phosphor-icons/react";
import { Exit } from "effect";
import { useState } from "react";

import { addPanel } from "@/client/api/dashboards";
import { errorMessage } from "@/client/api/request";
import { sqlAtom } from "@/client/api/sql";
import { dataOf, useAction, useResult } from "@/client/api/use-result";
import { Btn, ErrorStrip, GlassDialog } from "@/client/components/optic";
import { Field, FieldLabel } from "@/client/components/ui/field";
import { Input } from "@/client/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/client/components/ui/select";

import { ExampleChart } from "./ExampleChart.tsx";
import type { PanelOptions, PanelTemplate } from "./templates.ts";
import { defaultOptions, TEMPLATES } from "./templates.ts";

const EVENT_NAMES =
  "select event from events group by event order by count(*) desc limit 50";

const draftFrom = (template: PanelTemplate, options: PanelOptions) => ({
  name: template.title(options),
  query: template.build(options),
});

const EventField = ({
  projectId,
  value,
  onChange,
}: {
  readonly projectId: number;
  readonly value: string;
  readonly onChange: (event: string) => void;
}) => {
  const names = useResult(
    sqlAtom({ projectId, query: EVENT_NAMES, limit: 50 }),
  );
  const known = (dataOf(names)?.results ?? [])
    .map(([name]) => name)
    .filter((name): name is string => typeof name === "string");
  if (known.length === 0) {
    return (
      <Field>
        <FieldLabel htmlFor="panel-event">Event</FieldLabel>
        <Input
          id="panel-event"
          value={value}
          required
          placeholder="$pageview"
          onChange={(change) => {
            onChange(change.target.value);
          }}
        />
      </Field>
    );
  }
  return (
    <Field>
      <FieldLabel>Event</FieldLabel>
      <Select
        value={value}
        onValueChange={(next) => {
          if (typeof next === "string") {
            onChange(next);
          }
        }}
      >
        <SelectTrigger aria-label="Event" className="w-full">
          <SelectValue>{value}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {known.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
};

const Options = ({
  projectId,
  template,
  options,
  onChange,
}: {
  readonly projectId: number;
  readonly template: PanelTemplate;
  readonly options: PanelOptions;
  readonly onChange: (options: PanelOptions) => void;
}) => (
  <>
    {template.options.includes("event") ? (
      <EventField
        projectId={projectId}
        value={options.event ?? ""}
        onChange={(event) => {
          onChange({ ...options, event });
        }}
      />
    ) : null}
  </>
);

const Problem = ({
  failed,
  error,
}: {
  readonly failed: boolean;
  readonly error: unknown;
}) => (failed ? <ErrorStrip>{errorMessage(error)}</ErrorStrip> : null);

export const AddPanelDialog = ({
  projectId,
  dashboardId,
  onBoard,
  onClose,
}: {
  readonly projectId: number;
  readonly dashboardId: number;
  readonly onBoard: ReadonlySet<string>;
  readonly onClose: () => void;
}) => {
  const [choosing, setChoosing] = useState<{
    template: PanelTemplate;
    options: PanelOptions;
  } | null>(null);
  const add = useAction(addPanel({ projectId, dashboardId }));
  const addDraft = (template: PanelTemplate, options: PanelOptions) => {
    void add.run(draftFrom(template, options)).then((exit) => {
      if (Exit.isSuccess(exit)) {
        onClose();
      }
    });
  };
  return (
    <GlassDialog
      title="Add a chart"
      size="lg"
      busy={add.pending}
      onClose={onClose}
    >
      {choosing === null ? (
        <ul className="oh-templates" aria-label="Charts">
          {TEMPLATES.map((template) => (
            <li key={template.kind}>
              <button
                type="button"
                disabled={add.pending}
                className="oh-template"
                onClick={() => {
                  const options = defaultOptions(template);
                  if (template.needsEvent) {
                    setChoosing({ template, options });
                  } else {
                    addDraft(template, options);
                  }
                }}
              >
                <span className="flex min-h-5 items-center gap-2">
                  <span className="oh-row-name">{template.name}</span>
                  {onBoard.has(template.kind) ? (
                    <span className="ml-auto flex flex-none items-center gap-1 text-(length:--o-t-xs) text-(--o-ink-3)">
                      <CheckIcon aria-hidden className="size-3.5" />
                      <span className="max-sm:sr-only">Added</span>
                    </span>
                  ) : null}
                </span>
                <ExampleChart example={template.example} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <form
          onSubmit={(submit) => {
            submit.preventDefault();
            addDraft(choosing.template, choosing.options);
          }}
        >
          <Options
            projectId={projectId}
            template={choosing.template}
            options={choosing.options}
            onChange={(options) => {
              setChoosing({ ...choosing, options });
            }}
          />
          <Problem failed={add.failed} error={add.error} />
          <div className="o-dialog-actions">
            <Btn
              variant="quiet"
              onClick={() => {
                setChoosing(null);
              }}
            >
              Back
            </Btn>
            <Btn type="submit" variant="primary" pending={add.pending}>
              Add chart
            </Btn>
          </div>
        </form>
      )}
      {choosing === null ? (
        <>
          <Problem failed={add.failed} error={add.error} />
          <div className="o-dialog-actions">
            <Btn variant="quiet" disabled={add.pending} onClick={onClose}>
              Cancel
            </Btn>
          </div>
        </>
      ) : null}
    </GlassDialog>
  );
};
