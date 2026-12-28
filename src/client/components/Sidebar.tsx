import { ArrowLeftIcon, XIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { AccountMenu } from "@/client/components/AccountMenu";
import { useGatewayUrl } from "@/client/components/AllAppsLink";
import { Logo } from "@/client/components/Logo";
import { ProjectSwitcher } from "@/client/components/ProjectSwitcher";
import { ROW_FOCUS, RowLabel } from "@/client/components/SidebarRow";
import { Button } from "@/client/components/ui/button";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  Sidebar as UiSidebar,
  useSidebar,
} from "@/client/components/ui/sidebar";
import type { NavItem } from "@/client/navigation/items";
import { navItems, settingsNavItem } from "@/client/navigation/items";

const SidebarNavLink = ({
  item,
  projectId,
}: {
  readonly item: NavItem;
  readonly projectId: number;
}) => {
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem>
      <Link
        to={item.to}
        params={{ projectId }}
        activeOptions={{ exact: item.exact, includeSearch: false }}
        className={cn("block", ROW_FOCUS)}
        onClick={() => {
          setOpenMobile(false);
        }}
      >
        {({ isActive }) => (
          <SidebarMenuButton
            className="px-3"
            render={<span />}
            isActive={isActive}
          >
            <RowLabel icon={item.icon}>{item.label}</RowLabel>
          </SidebarMenuButton>
        )}
      </Link>
    </SidebarMenuItem>
  );
};

export const Sidebar = ({ projectId }: { readonly projectId: number }) => {
  const { isMobile, setOpenMobile } = useSidebar();
  const gatewayUrl = useGatewayUrl();
  return (
    <UiSidebar collapsible="offcanvas">
      <SidebarHeader className="px-3 pb-4 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
        <div className="relative">
          <SidebarMenu className={cn(isMobile && "[&>li:first-child]:pr-9")}>
            {gatewayUrl === null ? null : (
              <SidebarMenuItem>
                <a href={gatewayUrl} className={cn("block", ROW_FOCUS)}>
                  <SidebarMenuButton className="px-3" render={<span />}>
                    <RowLabel icon={ArrowLeftIcon}>All apps</RowLabel>
                  </SidebarMenuButton>
                </a>
              </SidebarMenuItem>
            )}
            <SidebarMenuItem>
              <Link
                to="/project/$projectId"
                params={{ projectId }}
                onClick={() => {
                  setOpenMobile(false);
                }}
                className={cn("block", ROW_FOCUS)}
              >
                <SidebarMenuButton className="px-3" render={<span />}>
                  <Logo />
                </SidebarMenuButton>
              </Link>
            </SidebarMenuItem>
            <SidebarMenuItem className="mt-1.5">
              <ProjectSwitcher projectId={projectId} />
            </SidebarMenuItem>
          </SidebarMenu>
          {isMobile ? (
            <span className="absolute top-0.5 right-[5px]">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Close"
                onClick={() => {
                  setOpenMobile(false);
                }}
              >
                <XIcon aria-hidden />
              </Button>
            </span>
          ) : null}
        </div>
      </SidebarHeader>
      <SidebarContent>
        <nav aria-label="Main navigation">
          <SidebarGroup className="px-3 py-0">
            <SidebarGroupContent>
              <SidebarMenu>
                {navItems.map((item) => (
                  <SidebarNavLink
                    key={item.label}
                    item={item}
                    projectId={projectId}
                  />
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarFooter className="px-3 pb-safe">
        <SidebarMenu>
          <SidebarNavLink item={settingsNavItem} projectId={projectId} />
          <AccountMenu />
        </SidebarMenu>
      </SidebarFooter>
    </UiSidebar>
  );
};
