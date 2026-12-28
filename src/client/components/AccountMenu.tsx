import { UserIcon } from "@phosphor-icons/react";

import { meAtom } from "@/client/api/me";
import { dataOf, useResult } from "@/client/api/use-result";
import { RowLabel } from "@/client/components/SidebarRow";
import {
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/client/components/ui/sidebar";
import { firstName } from "@/client/lib/first-name";

export const AccountMenu = () => {
  const me = dataOf(useResult(meAtom));
  return (
    <SidebarMenuItem>
      <SidebarMenuButton className="pointer-events-none px-3" render={<span />}>
        <RowLabel icon={UserIcon}>
          {firstName(me?.first_name ?? "") || "Account"}
        </RowLabel>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
};
