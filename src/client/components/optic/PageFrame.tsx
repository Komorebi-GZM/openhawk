import { CaretRightIcon } from "@phosphor-icons/react";
import { cn } from "cn";
import { useEffect, useRef, type ReactNode } from "react";

export function PageFrame({
  head,
  band,
  children,
}: {
  head?: ReactNode;
  band?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="o-page">
      <div className="o-scroll">
        {head}
        {band ? <div className="o-band">{band}</div> : null}
        <div className="o-content">{children}</div>
      </div>
    </div>
  );
}

export function PageHead({
  title,
  actions,
  parent,
  description,
  meta,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  parent?: ReactNode;
  description?: ReactNode;
  meta?: ReactNode;
}) {
  if (parent) {
    return (
      <header className="o-trail-head pb-4!">
        <div className="o-trail">
          <nav className="o-crumbs" aria-label="Breadcrumb">
            {parent}
            <CaretRightIcon aria-hidden />
          </nav>
          <h1 title={typeof title === "string" ? title : undefined}>{title}</h1>
        </div>
        {description ? (
          <p className="o-trail-desc mt-0! wrap-anywhere">{description}</p>
        ) : null}
        {meta ? (
          <div
            className={cn(
              "col-span-full flex flex-wrap items-center gap-2",
              description ? "mt-3" : "mt-2",
            )}
          >
            {meta}
          </div>
        ) : null}
        {actions ? <div className="o-trail-actions">{actions}</div> : null}
      </header>
    );
  }
  return (
    <header className="o-page-head">
      <h1>{title}</h1>
      {actions ? <div className="o-page-head-actions">{actions}</div> : null}
    </header>
  );
}

function isTyping(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement)
    return target.type !== "checkbox" && target.type !== "radio";
  return (
    target.isContentEditable || /^(?:TEXTAREA|SELECT)$/u.test(target.tagName)
  );
}

export function usePageShortcuts(keys: Record<string, () => void>) {
  const keysRef = useRef(keys);
  useEffect(() => {
    keysRef.current = keys;
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTyping(event.target)) return;
      if (
        document.querySelector(
          '[data-slot="dialog-content"], [data-slot="select-content"]',
        )
      )
        return;
      const run = keysRef.current[event.key.toLowerCase()];
      if (!run) return;
      event.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
