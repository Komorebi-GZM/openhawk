import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

export const ROW_FOCUS =
  "rounded-(--o-r-ctl) focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-(--o-focus)";

export const RowLabel = ({
  icon: RowIcon,
  children,
}: {
  readonly icon: Icon;
  readonly children: ReactNode;
}) => (
  <>
    <span className="grid size-6 shrink-0 place-items-center">
      <RowIcon aria-hidden />
    </span>
    <span className="min-w-0 flex-1 truncate">{children}</span>
  </>
);
