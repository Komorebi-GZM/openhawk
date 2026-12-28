import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";
import { useLayoutEffect, useRef, type ReactNode } from "react";

import type { Intent } from "@/client/lib/preload-intent";

export function Spinner() {
  return <span className="o-spin o-xs" aria-hidden />;
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  ...aria
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  return (
    <SwitchPrimitive.Root
      className="o-switch"
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
      {...aria}
    >
      <SwitchPrimitive.Thumb className="o-switch-thumb" />
    </SwitchPrimitive.Root>
  );
}

function useLozenge<Box extends HTMLElement>(active: string | number) {
  const boxRef = useRef<Box>(null);
  const lzRef = useRef<HTMLSpanElement>(null);
  const lastRef = useRef<{ l: number; t: number; w: number; h: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const box = boxRef.current;
    const lz = lzRef.current;
    if (!box || !lz) return;
    const place = (animate: boolean) => {
      const on = box.querySelector<HTMLElement>(
        `[data-value="${String(active)}"]`,
      );
      if (!on || !on.offsetWidth) {
        lz.style.opacity = "0";
        lastRef.current = null;
        return;
      }
      lz.style.opacity = "1";
      const to = {
        l: on.offsetLeft,
        t: on.offsetTop,
        w: on.offsetWidth,
        h: on.offsetHeight,
      };
      const from = lastRef.current;
      lastRef.current = to;
      Object.assign(lz.style, {
        left: `${to.l}px`,
        top: `${to.t}px`,
        width: `${to.w}px`,
        height: `${to.h}px`,
      });
      const reduce = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      if (!animate || reduce || !from || !from.w) return;
      if (from.l === to.l && from.w === to.w && from.t === to.t) return;
      const dx = from.l - to.l;
      const dy = from.t - to.t;
      const sx = from.w / to.w;
      lz.animate(
        [
          { transform: `translate(${dx}px, ${dy}px) scaleX(${sx})` },
          {
            transform: `translate(${dx * 0.35}px, ${dy * 0.35}px) scale(${(1 + sx) / 2 + Math.min(Math.abs(dx), 80) / 400}, .9)`,
            offset: 0.45,
          },
          { transform: "none" },
        ],
        { duration: 260, easing: "cubic-bezier(.3, 1.2, .5, 1)" },
      );
    };
    place(true);
    const resize = new ResizeObserver(() => place(false));
    resize.observe(box);
    for (const child of box.children) resize.observe(child);
    void document.fonts.ready.then(() => place(false));
    return () => resize.disconnect();
  }, [active]);
  return { boxRef, lzRef };
}

export function Seg<T extends string | number>({
  options,
  value,
  onChange,
  label,
  size = "md",
  intent,
}: {
  options: readonly { value: T; label: ReactNode; disabled?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  intent?: (value: T) => Intent;
  size?: "sm" | "md";
}) {
  const { boxRef, lzRef } = useLozenge<HTMLDivElement>(value);
  const enabled = options.filter((option) => !option.disabled);
  return (
    <div
      ref={boxRef}
      role="radiogroup"
      aria-label={label}
      className={cn("o-seg", size === "sm" && "o-sm")}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const index = enabled.findIndex((option) => option.value === value);
        const next = enabled[(index + step + enabled.length) % enabled.length];
        if (!next) return;
        onChange(next.value);
        boxRef.current
          ?.querySelector<HTMLButtonElement>(`[data-value="${next.value}"]`)
          ?.focus();
      }}
    >
      <span ref={lzRef} className="o-lz o-thick o-cast" aria-hidden />
      {options.map((option) => {
        const on = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            data-value={option.value}
            data-lz-on={on ? "" : undefined}
            disabled={option.disabled}
            {...(on ? undefined : intent?.(option.value))}
            onClick={() => {
              if (!on) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function NavSeg({
  label,
  active,
  children,
}: {
  label: string;
  active: string;
  children: ReactNode;
}) {
  const { boxRef, lzRef } = useLozenge(active);
  return (
    <nav ref={boxRef} aria-label={label} className="o-seg o-ws-nav">
      <span ref={lzRef} className="o-lz o-thick o-cast" aria-hidden />
      {children}
    </nav>
  );
}
