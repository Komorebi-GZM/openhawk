import { cn } from "cn";
import type { ReactNode } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/client/components/ui/dialog";

import { Btn } from "./Button";

export function GlassDialog({
  title,
  description,
  onClose,
  busy = false,
  size = "md",
  className,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  size?: "md" | "lg";
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogContent className={cn("o-dialog", `o-dialog-${size}`, className)}>
        <div className="o-dialog-head">
          <DialogTitle className="o-dialog-title">{title}</DialogTitle>
          {description ? (
            <DialogDescription className="o-dialog-desc" render={<div />}>
              {description}
            </DialogDescription>
          ) : null}
        </div>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmAction({
  title,
  confirmLabel,
  onConfirm,
  onClose,
  pending = false,
  finalFocus,
  children,
}: {
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  pending?: boolean;
  finalFocus?: () => HTMLElement | null;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent className="o-dialog o-confirm" finalFocus={finalFocus}>
        <div className="o-dialog-head">
          <DialogTitle className="o-dialog-title">{title}</DialogTitle>
          {children ? (
            <DialogDescription className="o-dialog-desc" render={<div />}>
              {children}
            </DialogDescription>
          ) : null}
        </div>
        <div className="o-dialog-actions">
          <Btn variant="quiet" disabled={pending} onClick={onClose}>
            Cancel
          </Btn>
          <Btn variant="destroy" pending={pending} onClick={onConfirm}>
            {confirmLabel}
          </Btn>
        </div>
      </DialogContent>
    </Dialog>
  );
}
