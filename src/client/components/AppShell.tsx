import { SidebarSimpleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

import { AllAppsLink } from "@/client/components/AllAppsLink";
import { LateNotice } from "@/client/components/LateNotice";
import { Logo } from "@/client/components/Logo";
import { btnClass } from "@/client/components/optic";
import { Sidebar } from "@/client/components/Sidebar";
import {
  SidebarInset,
  SidebarProvider,
  useSidebar,
} from "@/client/components/ui/sidebar";

const MobileTopBar = () => {
  const { toggleSidebar } = useSidebar();
  return (
    <div className="oh-mobile-bar">
      <button
        type="button"
        aria-label="Toggle sidebar"
        className={`${btnClass("quiet", "sm")} o-icon-btn`}
        onClick={toggleSidebar}
      >
        <SidebarSimpleIcon aria-hidden />
      </button>
      <Logo />
    </div>
  );
};

export const AppShell = ({
  projectId,
  children,
}: {
  readonly projectId: number;
  readonly children: ReactNode;
}) => (
  <SidebarProvider className="h-dvh min-h-0 overflow-hidden">
    <a
      href="#content"
      onClick={(event) => {
        event.preventDefault();
        document.getElementById("content")?.focus();
      }}
      className="fixed top-3 left-3 z-50 inline-flex h-(--o-h-md) items-center rounded-(--o-r-ctl) bg-popover px-3 text-(length:--o-t-sm) font-medium text-(--o-ink) shadow-md outline-2 outline-(--o-focus) not-focus:sr-only"
    >
      Skip to content
    </a>
    <Sidebar projectId={projectId} />
    <SidebarInset
      id="content"
      tabIndex={-1}
      className="o-canvas min-h-0 min-w-0 overflow-hidden outline-none"
    >
      <MobileTopBar />
      <LateNotice projectId={projectId} />
      <div className="min-h-0 min-w-0 flex-1">{children}</div>
    </SidebarInset>
  </SidebarProvider>
);

export const BareShell = ({ children }: { readonly children: ReactNode }) => (
  <div className="oh-bare">
    <main className="oh-bare-main">
      <AllAppsLink />
      {children}
    </main>
  </div>
);
