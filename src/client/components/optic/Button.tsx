import { cn } from "cn";
import type { ButtonHTMLAttributes, ReactNode } from "react";

import { Spinner } from "./controls";

type BtnVariant = "primary" | "secondary" | "quiet" | "destroy";
type BtnSize = "sm";

export function btnClass(variant: BtnVariant = "secondary", size?: BtnSize) {
  return cn(
    "o-btn",
    variant === "primary" && "o-btn-primary",
    variant === "secondary" && "o-btn-secondary",
    variant === "quiet" && "o-btn-quiet",
    variant === "destroy" && "o-btn-destroy",
    size === "sm" && "o-sm",
  );
}

export function Btn({
  variant = "secondary",
  size,
  pending = false,
  icon,
  className,
  disabled,
  children,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: BtnVariant;
  size?: BtnSize;
  pending?: boolean;
  icon?: ReactNode;
}) {
  return (
    <button
      type={type}
      className={cn(btnClass(variant, size), className)}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...props}
    >
      {pending ? <Spinner /> : icon}
      {children}
    </button>
  );
}
