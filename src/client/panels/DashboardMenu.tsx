import { useAtomSet } from "@effect/atom-react";
import {
  CaretUpDownIcon,
  PencilSimpleIcon,
  PlusIcon,
  SquaresFourIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Exit } from "effect";
import { useState } from "react";
import type { ComponentProps } from "react";
import { toast } from "sonner";

import { errorOf, invalidate } from "@/client/api/atoms";
import type {
  Dashboard,
  DashboardNaming,
  useActiveDashboard,
} from "@/client/api/dashboards";
import {
  createDashboard,
  dashboardKeys,
  dashboardListAtom,
  deleteDashboard,
  renameDashboard,
} from "@/client/api/dashboards";
import { errorMessage } from "@/client/api/request";
import { dataOf, useAction, useResult } from "@/client/api/use-result";
import { Btn, ConfirmAction, GlassDialog } from "@/client/components/optic";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";
import { Field, FieldError, FieldLabel } from "@/client/components/ui/field";
import { Input } from "@/client/components/ui/input";
import { usePreloadIntentOf } from "@/client/lib/preload-intent";

export type Choices = ReturnType<typeof useActiveDashboard>["choices"];

const MAX_NAME_LENGTH = 400;
const ASKED_NAME_LENGTH = 40;

const nameOf = ({ name }: { readonly name: string }) =>
  name === "" ? "Untitled" : name;

const shortName = (dashboard: Dashboard) => {
  const name = nameOf(dashboard);
  return name.length > ASKED_NAME_LENGTH
    ? `${name.slice(0, ASKED_NAME_LENGTH - 1).trimEnd()}…`
    : name;
};

const NameDialog = ({
  title,
  submit,
  current = "",
  action,
  onSaved,
  onClose,
}: {
  readonly title: string;
  readonly submit: string;
  readonly current?: string;
  readonly action: DashboardNaming;
  readonly onSaved?: (saved: Dashboard) => void;
  readonly onClose: () => void;
}) => {
  const [name, setName] = useState(current);
  const save = useAction(action);
  const wanted = name.trim();
  return (
    <GlassDialog title={title} busy={save.pending} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (wanted !== "") {
            void save.run(wanted).then((exit) => {
              if (Exit.isSuccess(exit)) {
                onClose();
                onSaved?.(exit.value);
              }
            });
          }
        }}
      >
        <Field>
          <FieldLabel htmlFor="dashboard-name">Name</FieldLabel>
          <Input
            id="dashboard-name"
            value={name}
            maxLength={MAX_NAME_LENGTH}
            autoComplete="off"
            readOnly={save.pending}
            aria-invalid={save.failed}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          {save.failed ? (
            <FieldError>{errorMessage(save.error)}</FieldError>
          ) : null}
        </Field>
        <div className="o-dialog-actions">
          <Btn variant="quiet" disabled={save.pending} onClick={onClose}>
            Cancel
          </Btn>
          <Btn
            type="submit"
            variant="primary"
            pending={save.pending}
            disabled={wanted === ""}
          >
            {submit}
          </Btn>
        </div>
      </form>
    </GlassDialog>
  );
};

const DeleteDialog = ({
  projectId,
  dashboard,
  onDeleted,
  onClose,
}: {
  readonly projectId: number;
  readonly dashboard: Dashboard;
  readonly onDeleted: () => Promise<void>;
  readonly onClose: () => void;
}) => {
  const remove = useAction(
    deleteDashboard({ projectId, dashboardId: dashboard.id }),
  );
  const listAtom = dashboardListAtom(projectId);
  const list = dataOf(useResult(listAtom));
  const setList = useAtomSet(listAtom);
  const refresh = useAtomSet(invalidate);
  return (
    <ConfirmAction
      title={`Delete the "${shortName(dashboard)}" dashboard?`}
      confirmLabel="Delete"
      pending={remove.pending}
      onConfirm={() => {
        void remove.run().then(async (exit) => {
          if (Exit.isFailure(exit)) {
            toast.error(errorMessage(errorOf(exit.cause)));
            return;
          }
          onClose();
          if (list !== undefined) {
            setList({
              ...list,
              results: list.results.filter(({ id }) => id !== dashboard.id),
            });
          }
          toast.success("Deleted the dashboard.");
          await onDeleted();
          refresh([dashboardKeys.one(projectId)]);
        });
      }}
      onClose={onClose}
    >
      You won&apos;t see its charts in OpenHawk anymore. Your events stay.
    </ConfirmAction>
  );
};

const DashboardMenu = ({
  projectId,
  choices,
  dashboard,
}: {
  readonly projectId: number;
  readonly choices: Choices;
  readonly dashboard: Dashboard | null;
}) => {
  const navigate = useNavigate({ from: "/project/$projectId/" });
  const search = useSearch({ from: "/project/$projectId/" });
  const [dialog, setDialog] = useState<"new" | "rename" | "delete" | null>(
    null,
  );
  const intent = usePreloadIntentOf<number>(async (router, id) =>
    router.preloadRoute({
      to: "/project/$projectId",
      params: { projectId },
      search: { ...search, dashboard: id },
    }),
  );
  const open = async (id?: number) =>
    navigate({ search: (previous) => ({ ...previous, dashboard: id }) });
  const close = () => {
    setDialog(null);
  };
  const rows =
    dashboard === null || choices.some((row) => row.id === dashboard.id)
      ? choices
      : [dashboard, ...choices];
  const title = dashboard === null ? "Dashboard" : nameOf(dashboard);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          title={title}
          className="-my-0.5 -ml-2 inline-flex max-w-[min(48vw,22rem)] cursor-pointer items-center gap-1.5 rounded-(--o-r-sm) px-2 py-0.5 text-left hover:inset-ring hover:inset-ring-(--o-line) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--o-focus) data-popup-open:inset-ring data-popup-open:inset-ring-(--o-line)"
        >
          <span className="truncate">{title}</span>
          <CaretUpDownIcon
            aria-hidden
            className="size-3.5 flex-none text-(--o-ink-3)"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-max max-w-[min(var(--available-width),20rem)]">
          {rows.length === 0 ? null : (
            <>
              <DropdownMenuRadioGroup
                value={dashboard?.id}
                aria-label="Dashboards"
                onValueChange={(id: number) => {
                  void open(id);
                }}
              >
                {rows.map((row) => (
                  <DropdownMenuRadioItem
                    key={row.id}
                    value={row.id}
                    closeOnClick
                    title={nameOf(row)}
                    {...intent(row.id)}
                  >
                    <SquaresFourIcon aria-hidden />
                    <span className="truncate">{nameOf(row)}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            onClick={() => {
              setDialog("new");
            }}
          >
            <PlusIcon aria-hidden />
            New dashboard
          </DropdownMenuItem>
          {dashboard === null ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  setDialog("rename");
                }}
              >
                <PencilSimpleIcon aria-hidden />
                Rename dashboard
              </DropdownMenuItem>
            </>
          )}
          {dashboard === null || rows.length < 2 ? null : (
            <DropdownMenuItem
              className="text-(--o-bad)! [&_svg]:text-(--o-bad)!"
              onClick={() => {
                setDialog("delete");
              }}
            >
              <TrashIcon aria-hidden />
              Delete dashboard
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog === "new" ? (
        <NameDialog
          title="New dashboard"
          submit="Create"
          action={createDashboard(projectId)}
          onSaved={({ id }) => {
            void open(id);
          }}
          onClose={close}
        />
      ) : null}
      {dialog === "rename" && dashboard !== null ? (
        <NameDialog
          title="Rename dashboard"
          submit="Rename"
          current={dashboard.name}
          action={renameDashboard({ projectId, dashboardId: dashboard.id })}
          onSaved={({ id }) => {
            void open(id);
          }}
          onClose={close}
        />
      ) : null}
      {dialog === "delete" && dashboard !== null ? (
        <DeleteDialog
          projectId={projectId}
          dashboard={dashboard}
          onDeleted={open}
          onClose={close}
        />
      ) : null}
    </>
  );
};

export const DashboardTitle = ({
  charted,
  ...menu
}: ComponentProps<typeof DashboardMenu> & { readonly charted: boolean }) =>
  charted ? <DashboardMenu {...menu} /> : <>Dashboard</>;
