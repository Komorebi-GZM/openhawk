import { WarningCircleIcon } from "@phosphor-icons/react";
import { cn } from "cn";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";

import { errorOf } from "@/client/api/atoms";
import {
  canRetry,
  failureText,
  loadFailure,
  statusTitle,
} from "@/client/api/request";
import type { Query } from "@/client/api/use-result";
import {
  Btn,
  PageFrame,
  PageHead,
  Panel,
  SectionMessage,
} from "@/client/components/optic";

const GHOST_LINES = [72, 56, 64];

export const LoadingRows = () => (
  <div className="oh-ghost-lines" aria-label="Loading">
    {GHOST_LINES.map((width) => (
      <span key={width} className="o-ghost" style={{ width: `${width}%` }} />
    ))}
  </div>
);

export const GhostTitle = () => (
  <span aria-label="Loading" className="flex h-5 w-48 max-w-full items-center">
    <span className="o-ghost w-full" />
  </span>
);

export const GhostLine = () => (
  <span className="flex h-5 w-72 max-w-full items-center" aria-hidden>
    <span className="o-ghost w-full" />
  </span>
);

const PHONE_HEIGHTS = {
  1: "",
  2: "max-md:h-[52px] max-md:items-start",
  3: "max-md:h-[82px] max-md:items-start",
} as const;

export const GhostChips = ({
  phoneRows = 1,
}: {
  readonly phoneRows?: keyof typeof PHONE_HEIGHTS;
}) => (
  <span
    className={cn(
      "flex h-[22px] w-72 max-w-full items-center",
      PHONE_HEIGHTS[phoneRows],
    )}
    aria-hidden
  >
    <span className="o-ghost w-full" />
  </span>
);

export const PagePending = ({
  title,
  parent,
  meta,
}: {
  readonly title: string;
  readonly parent?: string;
  readonly meta?: ReactNode;
}) => (
  <PageFrame
    head={
      <PageHead
        title={title === "" ? <GhostTitle /> : title}
        meta={meta}
        parent={
          parent === undefined ? undefined : (
            <span className="o-crumb-link">{parent}</span>
          )
        }
      />
    }
  >
    <Panel>
      <LoadingRows />
    </Panel>
  </PageFrame>
);

export const QueryError = ({
  error,
  onRetry,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
}) => {
  const failure = loadFailure(error);
  return (
    <div className="text-(length:--o-t-sm)">
      <SectionMessage
        icon={WarningCircleIcon}
        tone="bad"
        title="This didn't load"
        actions={
          canRetry(failure) ? (
            <Btn size="sm" onClick={onRetry}>
              Try again
            </Btn>
          ) : undefined
        }
      >
        <span title={statusTitle(failure)}>{failureText(failure)}</span>
      </SectionMessage>
    </div>
  );
};

const orLoading = (loading: ReactNode | undefined) =>
  loading === undefined ? <LoadingRows /> : loading;

export const QueryState = <Data,>({
  query,
  children,
  loading,
  renderError,
}: {
  readonly query: Query<Data>;
  readonly children: (data: Data) => ReactNode;
  readonly loading?: ReactNode;
  readonly renderError?: (failure: unknown) => ReactNode;
}): ReactNode =>
  AsyncResult.match(query.result, {
    onInitial: () => orLoading(loading),
    onSuccess: ({ value }) => children(value),
    onFailure: (failure) => {
      if (failure.waiting) {
        return orLoading(loading);
      }
      const error = errorOf(failure.cause);
      return renderError === undefined ? (
        <QueryError error={error} onRetry={query.retry} />
      ) : (
        renderError(error)
      );
    },
  });
