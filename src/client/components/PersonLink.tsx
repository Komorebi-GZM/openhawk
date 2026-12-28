import { UserIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { CHIP } from "@/client/components/Metadata";

export const PersonLink = ({
  projectId,
  personId,
  name,
}: {
  readonly projectId: number;
  readonly personId: string;
  readonly name: string;
}) => (
  <Link
    to="/project/$projectId/people/$personId"
    params={{ projectId, personId }}
    className={cn(
      CHIP,
      "bg-(--o-fill) text-(--o-ink) hover:bg-(--o-nav-on) focus-visible:outline-2 focus-visible:outline-(--o-focus)",
    )}
  >
    <UserIcon aria-hidden />
    <span className="truncate">{name}</span>
  </Link>
);
