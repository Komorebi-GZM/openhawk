import { cn } from "cn";
import type { ComponentProps } from "react";

export const Field = ({ className, ...props }: ComponentProps<"div">) => (
  <div
    data-slot="field"
    className={cn("flex flex-col", className)}
    {...props}
  />
);

export const FieldLabel = (props: ComponentProps<"label">) => (
  <label data-slot="field-label" {...props} />
);

export const FieldError = (props: ComponentProps<"p">) => (
  <p data-slot="field-error" role="alert" {...props} />
);
