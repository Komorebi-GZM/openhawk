import { InfoIcon, WarningIcon } from "@phosphor-icons/react";
import { cn } from "cn";
import type { ComponentType, ReactNode } from "react";

import { Spinner } from "./controls";

export function Panel({
  children,
  className,
  open = false,
}: {
  children: ReactNode;
  className?: string;
  open?: boolean;
}) {
  return (
    <section
      className={cn("o-panel o-thick o-cast", open && "oh-open", className)}
    >
      {children}
    </section>
  );
}

export function PanelHead({
  title,
  count,
  children,
  actions,
}: {
  title: ReactNode;
  count?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="o-res-head">
      <h2 className="o-panel-title">
        {title}
        {count != null ? <span className="o-count">{count}</span> : null}
      </h2>
      {children}
      <span className="o-grow" />
      {actions}
    </header>
  );
}

export function SectionMessage({
  icon: Icon,
  tone = "neutral",
  title,
  children,
  actions,
  divider = false,
  size,
}: {
  icon?: ComponentType<{ "aria-hidden"?: boolean }>;
  tone?: "neutral" | "ok" | "warn" | "bad";
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  divider?: boolean;
  size?: "page";
}) {
  return (
    <div
      className={cn(
        "o-msg",
        divider && "o-msg-divider",
        size === "page" && "o-msg-page",
      )}
      role={tone === "bad" ? "alert" : undefined}
    >
      {Icon ? (
        <span
          className={cn(
            "o-ic",
            tone === "ok" && "o-ok",
            tone === "warn" && "o-warn",
            tone === "bad" && "o-bad",
          )}
        >
          <Icon aria-hidden />
        </span>
      ) : null}
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {actions ? <div className="o-actions">{actions}</div> : null}
    </div>
  );
}

export function Notice({
  id,
  tone = "warn",
  role,
  className,
  children,
  actions,
}: {
  id?: string;
  tone?: "warn" | "info";
  role?: "status";
  className?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      id={id}
      role={role}
      className={cn("o-notice", tone === "info" && "o-notice-info", className)}
    >
      {tone === "info" ? <InfoIcon aria-hidden /> : <WarningIcon aria-hidden />}
      <span className="flex-1">{children}</span>
      {actions}
    </div>
  );
}

export function ErrorStrip({ children }: { children: ReactNode }) {
  return (
    <div className="o-error-strip m-0!" role="alert">
      <WarningIcon aria-hidden />
      <span>{children}</span>
    </div>
  );
}

export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="oh-waiting" role="status">
      <Spinner />
      {children}
    </div>
  );
}
