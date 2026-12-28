import { CheckIcon, CopyIcon } from "@phosphor-icons/react";
import { cn } from "cn";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { btnClass } from "./Button";

export function CopyButton({
  value,
  successMessage,
  label = "Copy",
  iconOnly = false,
  className,
}: {
  value: string;
  successMessage: string;
  label?: string;
  iconOnly?: boolean;
  className?: string;
}) {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const run = async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      toast.error("Couldn't copy to the clipboard");
      return;
    }
    toast.success(successMessage);
    setDone(true);
    timer.current = setTimeout(() => setDone(false), 2000);
  };

  return (
    <button
      type="button"
      className={cn(
        btnClass(iconOnly ? "quiet" : "secondary", "sm"),
        iconOnly && "o-icon-btn",
        className,
      )}
      {...(iconOnly ? { "aria-label": label, title: label } : {})}
      onClick={() => void run()}
    >
      {done ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
      {iconOnly ? null : <span className="o-t">{label}</span>}
    </button>
  );
}
