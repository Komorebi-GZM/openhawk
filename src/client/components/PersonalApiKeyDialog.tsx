import { Exit } from "effect";
import { useState } from "react";

import type { ApiKey, KeyFields, KeyPatch } from "@/client/api/keys";
import { createKey, updateKey } from "@/client/api/keys";
import { errorMessage } from "@/client/api/request";
import { useAction } from "@/client/api/use-result";
import { RelativeTime } from "@/client/components/Metadata";
import {
  Btn,
  CopyButton,
  ErrorStrip,
  GlassDialog,
  Notice,
  Seg,
} from "@/client/components/optic";
import { Field, FieldError, FieldLabel } from "@/client/components/ui/field";
import { Input } from "@/client/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/client/components/ui/select";
import type { ScopeLevel } from "@/client/lib/key-scopes";
import {
  ALL_ACCESS,
  KEY_SCOPE_PRESETS,
  keyScopeObjects,
  presetOf,
  scopeLevel,
  withScopeLevel,
} from "@/client/lib/key-scopes";

const LEVEL_LABELS: Readonly<Record<ScopeLevel, string>> = {
  none: "No access",
  read: "Read",
  write: "Write",
};

const LEVELS: readonly ScopeLevel[] = ["none", "read", "write"];

const PRESET_ITEMS = KEY_SCOPE_PRESETS.map(({ value, label }) => ({
  value,
  label,
}));

const ScopePicker = ({
  scopes,
  projectScoped,
  missing,
  onChange,
}: {
  readonly scopes: readonly string[];
  readonly projectScoped: boolean;
  readonly missing: boolean;
  readonly onChange: (scopes: readonly string[]) => void;
}) => {
  const preset = presetOf(scopes);
  return (
    <Field>
      <div className="oh-scope-head">
        <FieldLabel id="key-scopes" className="mb-0!">
          Scopes
        </FieldLabel>
        <Select
          items={PRESET_ITEMS}
          value={preset?.value ?? null}
          onValueChange={(value) => {
            const picked = KEY_SCOPE_PRESETS.find(
              (each) => each.value === value,
            );
            if (picked !== undefined) {
              onChange(picked.scopes);
            }
          }}
        >
          <SelectTrigger size="sm" aria-label="Preset">
            <SelectValue placeholder="Select preset" />
          </SelectTrigger>
          <SelectContent
            align="end"
            alignItemWithTrigger={false}
            className="w-auto"
          >
            {KEY_SCOPE_PRESETS.map((each) => (
              <SelectItem key={each.value} value={each.value}>
                {each.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {scopes.includes(ALL_ACCESS) ? (
        <Notice
          actions={
            <Btn
              size="sm"
              onClick={() => {
                onChange([]);
              }}
            >
              Reset
            </Btn>
          }
        >
          This key has full access to all supported endpoints. Give it only the
          scopes it needs.
        </Notice>
      ) : (
        <ul className="oh-scopes" aria-labelledby="key-scopes">
          {keyScopeObjects(projectScoped).map((object) => (
            <li key={object.key}>
              <span>{object.name}</span>
              <Seg
                size="sm"
                label={object.name}
                options={LEVELS.map((level) =>
                  object.levels.includes(level)
                    ? { value: level, label: LEVEL_LABELS[level] }
                    : {
                        value: level,
                        label: (
                          <span
                            title="Read only in OpenHawk"
                            className="text-(--o-ink)"
                          >
                            {LEVEL_LABELS[level]}
                          </span>
                        ),
                        disabled: true,
                      },
                )}
                value={scopeLevel(scopes, object)}
                onChange={(level) => {
                  onChange(withScopeLevel(scopes, object.key, level));
                }}
              />
            </li>
          ))}
        </ul>
      )}
      {missing ? (
        <FieldError className="px-0!">
          Your personal API key needs at least one scope.
        </FieldError>
      ) : null}
    </Field>
  );
};

const KeyForm = ({
  initial,
  projectScoped,
  pending,
  error,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  readonly initial: KeyFields;
  readonly projectScoped: boolean;
  readonly pending: boolean;
  readonly error: string | null;
  readonly submitLabel: string;
  readonly onSubmit: (fields: KeyFields) => void;
  readonly onCancel: () => void;
}) => {
  const [label, setLabel] = useState(initial.label);
  const [scopes, setScopes] = useState(initial.scopes);
  const [tried, setTried] = useState(false);
  const noScopes = scopes.length === 0;
  const noLabel = tried && label.trim() === "";
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        if (label.trim() !== "" && !noScopes) {
          onSubmit({ label: label.trim(), scopes });
        }
      }}
    >
      <Field>
        <FieldLabel htmlFor="key-label">Label</FieldLabel>
        <Input
          id="key-label"
          value={label}
          placeholder="Deploy script"
          aria-invalid={noLabel}
          aria-describedby={noLabel ? "key-label-error" : undefined}
          onChange={(event) => {
            setLabel(event.target.value);
          }}
        />
        {noLabel ? (
          <FieldError id="key-label-error">Add a label.</FieldError>
        ) : null}
      </Field>
      <ScopePicker
        scopes={scopes}
        projectScoped={projectScoped}
        missing={tried && noScopes}
        onChange={setScopes}
      />
      {error === null ? null : <ErrorStrip>{error}</ErrorStrip>}
      <div className="o-dialog-actions">
        <Btn variant="quiet" disabled={pending} onClick={onCancel}>
          Cancel
        </Btn>
        <Btn type="submit" variant="primary" pending={pending}>
          {submitLabel}
        </Btn>
      </div>
    </form>
  );
};

export const NewKeyDialog = ({
  projectId,
  onClose,
}: {
  readonly projectId: number;
  readonly onClose: () => void;
}) => {
  const [made, setMade] = useState<ApiKey | null>(null);
  const create = useAction(createKey(projectId));
  const close = () => {
    create.reset();
    onClose();
  };
  return (
    <GlassDialog
      size="lg"
      title={made === null ? "New personal API key" : "Your new key"}
      description={
        made === null
          ? "It works for this project only."
          : "Copy it now. You won't see it again."
      }
      busy={create.pending || made !== null}
      onClose={close}
    >
      {made === null ? (
        <KeyForm
          initial={{ label: "", scopes: [] }}
          projectScoped
          pending={create.pending}
          error={create.failed ? errorMessage(create.error) : null}
          submitLabel="Create key"
          onSubmit={(fields) => {
            void create.run(fields).then((exit) => {
              if (Exit.isSuccess(exit)) {
                setMade(exit.value);
              }
            });
          }}
          onCancel={close}
        />
      ) : (
        <>
          <div className="oh-secret">
            <code data-testid="new-key-value">{made.value}</code>
            <CopyButton
              value={made.value ?? ""}
              successMessage="Copied the key."
              label="Copy key"
              iconOnly
            />
          </div>
          <div className="o-dialog-actions">
            <Btn variant="primary" onClick={close}>
              Done
            </Btn>
          </div>
        </>
      )}
    </GlassDialog>
  );
};

const sameScopes = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((scope) => right.includes(scope));

const changedFields = (apiKey: ApiKey, fields: KeyFields): KeyPatch => ({
  ...(fields.label === apiKey.label ? {} : { label: fields.label }),
  ...(sameScopes(fields.scopes, apiKey.scopes)
    ? {}
    : { scopes: fields.scopes }),
});

export const reachOf = (key: ApiKey): string => {
  if (key.scoped_teams.length === 0) {
    return "all projects";
  }
  return key.scoped_teams.length === 1
    ? "this project only"
    : `${key.scoped_teams.length} projects`;
};

export const EditKeyDialog = ({
  apiKey,
  onClose,
}: {
  readonly apiKey: ApiKey;
  readonly onClose: () => void;
}) => {
  const update = useAction(updateKey(apiKey.id));
  const close = () => {
    update.reset();
    onClose();
  };
  return (
    <GlassDialog
      size="lg"
      title="Edit personal API key"
      description={
        <>
          Made <RelativeTime iso={apiKey.created_at} />, for {reachOf(apiKey)}.
        </>
      }
      busy={update.pending}
      onClose={close}
    >
      <KeyForm
        initial={{ label: apiKey.label, scopes: apiKey.scopes }}
        projectScoped={apiKey.scoped_teams.length > 0}
        pending={update.pending}
        error={update.failed ? errorMessage(update.error) : null}
        submitLabel="Save"
        onSubmit={(fields) => {
          const changes = changedFields(apiKey, fields);
          if (Object.keys(changes).length === 0) {
            close();
            return;
          }
          void update.run(changes).then((exit) => {
            if (Exit.isSuccess(exit)) {
              close();
            }
          });
        }}
        onCancel={close}
      />
    </GlassDialog>
  );
};
