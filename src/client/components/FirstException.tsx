import { useAtomSet } from "@effect/atom-react";
import { BugIcon, PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { Exit, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { Result } from "@/client/api/atoms";
import { errorOf, invalidate, pollWhile } from "@/client/api/atoms";
import type { TestErrorRun } from "@/client/api/first-run";
import {
  FIRST_EVENT_POLL_MS,
  TestErrorUnconfirmed,
  testErrorAtom,
} from "@/client/api/first-run";
import type { ListedIssue } from "@/client/api/issues";
import { issueKeys, issuesAtom } from "@/client/api/issues";
import { projectAtom } from "@/client/api/projects";
import { errorMessage } from "@/client/api/request";
import { dataOf, useAction, useResult } from "@/client/api/use-result";
import { Btn, SectionMessage, Waiting } from "@/client/components/optic";
import { DEFAULT_ISSUE_RANGE } from "@/client/lib/event-range";
import type { PageOf } from "@/client/lib/search-params";
import { pagingOf } from "@/client/lib/search-params";
import { TEST_ERROR_TYPE } from "@/server/errors/test-error";

const SendTestError = ({ projectId }: { readonly projectId: number }) => {
  const [sent, setSent] = useState(false);
  const [asked, setAsked] = useState<TestErrorRun["kind"]>("send");
  const send = useAction(testErrorAtom(projectId));
  const run = (test: TestErrorRun) => {
    setAsked(test.kind);
    void send.run(test).then((exit) => {
      if (Exit.isSuccess(exit)) {
        toast.success(`The test error arrived as ${TEST_ERROR_TYPE}.`);
        return;
      }
      const error = errorOf(exit.cause);
      if (error instanceof TestErrorUnconfirmed) {
        toast.info(error.message);
        return;
      }
      toast.error(errorMessage(error));
    });
  };
  const checking = send.pending && asked === "check";
  const sending = send.pending && !checking;
  const sendLabel = sent ? "Sent, waiting" : "Sending test error";
  return (
    <>
      {checking || send.error instanceof TestErrorUnconfirmed ? (
        <Btn
          size="sm"
          disabled={send.pending}
          pending={checking}
          onClick={() => {
            run({ kind: "check" });
          }}
        >
          {checking ? "Checking arrival" : "Check again"}
        </Btn>
      ) : null}
      <Btn
        size="sm"
        icon={<PaperPlaneTiltIcon aria-hidden />}
        disabled={send.pending}
        pending={sending}
        onClick={() => {
          setSent(false);
          run({
            kind: "send",
            onSent: () => {
              setSent(true);
              toast.info("Test error sent. Waiting for it to arrive…");
            },
          });
        }}
      >
        {sending ? sendLabel : "Send test error"}
      </Btn>
    </>
  );
};

const hasRows = (result: Result<PageOf<ListedIssue>>) =>
  Option.exists(AsyncResult.value(result), ({ rows }) => rows.length > 0);

const firstIssueAtom = Atom.family((projectId: number) =>
  pollWhile(
    issuesAtom({
      projectId,
      status: "all",
      range: DEFAULT_ISSUE_RANGE,
      q: "",
      orderBy: "last_seen",
      orderDirection: "DESC",
      paging: pagingOf(1, 1),
    }),
    FIRST_EVENT_POLL_MS,
    (result) => !hasRows(result),
  ),
);

const useCheckForFirstIssue = (projectId: number) => {
  const refresh = useAtomSet(invalidate);
  const found = hasRows(useResult(firstIssueAtom(projectId)).result);
  useEffect(() => {
    if (found) {
      refresh([issueKeys.exists(projectId)]);
    }
  }, [found, projectId, refresh]);
};

export const WaitingForFirstException = ({
  projectId,
}: {
  readonly projectId: number;
}) => {
  const project = dataOf(useResult(projectAtom(projectId)));
  useCheckForFirstIssue(projectId);
  return (
    <SectionMessage
      icon={BugIcon}
      title="No errors yet"
      size="page"
      actions={
        <>
          <SendTestError projectId={projectId} />
          <Waiting>Waiting for errors…</Waiting>
        </>
      }
    >
      {project?.autocapture_exceptions_opt_in === false ? (
        <>
          Exception autocapture is off in this project&apos;s settings, so only
          errors you send with <code>posthog.captureException(error)</code> show
          up here.
        </>
      ) : (
        <>
          Errors your app throws show up here. Call{" "}
          <code>posthog.captureException(error)</code> to send one you catch.
        </>
      )}
    </SectionMessage>
  );
};
