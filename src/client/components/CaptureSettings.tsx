import { VideoCameraSlashIcon } from "@phosphor-icons/react";
import { Exit } from "effect";
import { useState } from "react";
import { toast } from "sonner";

import { errorOf } from "@/client/api/atoms";
import { MEMBER_LEVEL } from "@/client/api/me";
import type { CaptureSetting } from "@/client/api/projects";
import {
  projectAtom,
  recordsSessions,
  setCaptureSetting,
} from "@/client/api/projects";
import { errorMessage } from "@/client/api/request";
import { dataOf, useAction, useResult } from "@/client/api/use-result";
import { SectionMessage, Switch } from "@/client/components/optic";
import { QueryState } from "@/client/components/QueryState";
import type { ProjectDetail } from "@/server/api/project-schemas";

interface Setting {
  readonly name: CaptureSetting;
  readonly label: string;
  readonly about?: string;
  readonly adminOnly: boolean;
  readonly needsRecording: boolean;
}

const RECORDING: Setting = {
  name: "session_recording_opt_in",
  label: "Session recording",
  adminOnly: false,
  needsRecording: false,
};

const NEEDS_RECORDING = "Needs session recording.";

const SWITCHES: readonly Setting[] = [
  RECORDING,
  {
    name: "capture_console_log_opt_in",
    label: "Console logs",
    about: "Saved with each recording.",
    adminOnly: true,
    needsRecording: true,
  },
  {
    name: "autocapture_exceptions_opt_in",
    label: "Exception autocapture",
    about: "Catches errors your code doesn't.",
    adminOnly: false,
    needsRecording: false,
  },
];

interface SwitchState {
  readonly projectId: number;
  readonly name: CaptureSetting;
  readonly label: string;
  readonly on: boolean;
  readonly disabled: boolean;
}

const CaptureSwitch = ({
  projectId,
  name,
  label,
  on,
  disabled,
}: SwitchState) => {
  const save = useAction(setCaptureSetting({ projectId, name }));
  const [asked, setAsked] = useState(on);
  return (
    <Switch
      aria-label={label}
      checked={save.pending ? asked : on}
      disabled={disabled || save.pending}
      onCheckedChange={(next) => {
        setAsked(next);
        void save.run(next).then((exit) => {
          if (Exit.isFailure(exit)) {
            toast.error(errorMessage(errorOf(exit.cause)));
          }
        });
      }}
    />
  );
};

const SwitchRow = ({
  about,
  ...state
}: SwitchState & { readonly about: string | undefined }) => (
  <div className="oh-setting">
    <div className="oh-row-text">
      <p className="oh-row-name">{state.label}</p>
      {about === undefined ? null : <p className="oh-row-sub">{about}</p>}
    </div>
    <CaptureSwitch {...state} />
  </div>
);

export const RecordingOff = ({
  project,
}: {
  readonly project: typeof ProjectDetail.Type;
}) => (
  <div className="oh-recording-off">
    <SectionMessage
      icon={VideoCameraSlashIcon}
      title="Session recording is off for this project"
      size="page"
    >
      Turn it on to record what people do on your site.
    </SectionMessage>
    <CaptureSwitch
      projectId={project.id}
      name={RECORDING.name}
      label={RECORDING.label}
      on={false}
      disabled={false}
    />
  </div>
);

export const RecordingSwitch = ({
  projectId,
}: {
  readonly projectId: number;
}) => {
  const project = dataOf(useResult(projectAtom(projectId)));
  return project === undefined ? null : (
    <SwitchRow
      projectId={projectId}
      name={RECORDING.name}
      label={RECORDING.label}
      about={RECORDING.about}
      on={recordsSessions(project)}
      disabled={false}
    />
  );
};

export const CaptureSettings = ({
  projectId,
}: {
  readonly projectId: number;
}) => {
  const project = useResult(projectAtom(projectId));
  return (
    <QueryState query={project}>
      {(detail) =>
        SWITCHES.map((item) => {
          if (item === RECORDING) {
            return <RecordingSwitch key={item.name} projectId={projectId} />;
          }
          const waiting = item.needsRecording && !recordsSessions(detail);
          return (
            <SwitchRow
              key={item.name}
              projectId={projectId}
              name={item.name}
              label={item.label}
              about={waiting ? NEEDS_RECORDING : item.about}
              on={detail[item.name] === true}
              disabled={
                waiting ||
                (item.adminOnly &&
                  detail.effective_membership_level === MEMBER_LEVEL)
              }
            />
          );
        })
      }
    </QueryState>
  );
};
