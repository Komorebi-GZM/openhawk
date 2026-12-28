import { useAtomSet } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { invalidate, pollWhile } from "@/client/api/atoms";
import { dashboardKeys } from "@/client/api/dashboards";
import { FIRST_EVENT_POLL_MS } from "@/client/api/first-run";
import { projectAtom } from "@/client/api/projects";
import { dataOf, useResult } from "@/client/api/use-result";
import { RecordingSwitch } from "@/client/components/CaptureSettings";
import { ExistingTokenDialog } from "@/client/components/ExistingTokenDialog";
import { InstallSteps, Step } from "@/client/components/InstallSnippet";
import { Panel, SectionMessage, Waiting } from "@/client/components/optic";

const Setup = ({
  projectId,
  token,
}: {
  readonly projectId: number;
  readonly token: string;
}) => {
  const [changingToken, setChangingToken] = useState(false);
  return (
    <Panel className="oh-first-run">
      <SectionMessage title="Add OpenHawk to your app" size="page">
        Charts fill in when the first event arrives.
      </SectionMessage>
      <InstallSteps
        token={token}
        note={
          <p className="mt-3! text-(--o-ink-2)">
            Already have a project token?{" "}
            <button
              type="button"
              className="oh-link"
              onClick={() => {
                setChangingToken(true);
              }}
            >
              Use it instead
            </button>
          </p>
        }
      >
        <Step
          title="3. Check that it works"
          text="Open your website to send the first event."
        >
          <Waiting>Waiting for events…</Waiting>
        </Step>
      </InstallSteps>
      <RecordingSwitch projectId={projectId} />
      {changingToken ? (
        <ExistingTokenDialog
          projectId={projectId}
          onClose={() => {
            setChangingToken(false);
          }}
        />
      ) : null}
    </Panel>
  );
};

export const FirstEvents = ({ projectId }: { readonly projectId: number }) => {
  const project = dataOf(useResult(projectAtom(projectId)));
  return project?.ingested_event === false ? (
    <Setup projectId={projectId} token={project.api_token} />
  ) : null;
};

export const useIngested = (projectId: number) => {
  const refresh = useAtomSet(invalidate);
  const polled = useMemo(
    () =>
      pollWhile(
        projectAtom(projectId),
        FIRST_EVENT_POLL_MS,
        (result) =>
          !Option.exists(
            AsyncResult.value(result),
            ({ ingested_event: ingested }) => ingested,
          ),
      ),
    [projectId],
  );
  const project = useResult(polled);
  const ingested = dataOf(project)?.ingested_event;
  const { waiting } = project.result;
  const waited = useRef<number>(undefined);
  useEffect(() => {
    if (ingested === false && !waiting) {
      waited.current = projectId;
    } else if (ingested === true && waited.current === projectId) {
      waited.current = undefined;
      toast.success("First event received.");
      refresh([dashboardKeys.one(projectId), dashboardKeys.panels(projectId)]);
    }
  }, [ingested, projectId, refresh, waiting]);
  return ingested === true;
};
