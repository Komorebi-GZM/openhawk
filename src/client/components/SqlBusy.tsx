import { DatabaseIcon } from "@phosphor-icons/react";

import { Btn, SectionMessage } from "@/client/components/optic";

export const SqlBusy = ({
  what,
  onRetry,
}: {
  readonly what: string;
  readonly onRetry: () => void;
}) => (
  <SectionMessage
    icon={DatabaseIcon}
    tone="warn"
    title="The database is busy"
    actions={
      <Btn size="sm" onClick={onRetry}>
        Try again
      </Btn>
    }
  >
    {`${what} couldn't load because the database is busy. Try again in a moment.`}
  </SectionMessage>
);
