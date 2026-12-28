import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

const buttonVariants = cva(
  "[&_svg]:pointer-events-none aria-invalid:outline-2 aria-invalid:outline-(--o-bad)",
  {
    variants: {
      variant: {
        default: "o-btn o-btn-primary",
        outline: "o-btn o-btn-secondary",
        secondary: "o-btn o-btn-secondary",
        ghost: "o-btn o-btn-quiet",
        danger: "o-btn o-btn-secondary o-btn-danger",
        destructive: "o-btn o-btn-destroy",
      },
      size: {
        default: "",
        xs: "o-sm",
        sm: "o-sm",
        lg: "o-lg",
        icon: "o-icon-btn",
        "icon-xs": "o-sm o-icon-btn",
        "icon-sm": "o-sm o-icon-btn",
        "icon-lg": "o-icon-btn",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button };
