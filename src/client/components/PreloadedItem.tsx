import type { Select as SelectPrimitive } from "@base-ui/react/select";

import { SelectItem } from "@/client/components/ui/select";
import type { Preload } from "@/client/lib/preload-intent";
import { usePreloadIntent } from "@/client/lib/preload-intent";

export const PreloadedItem = ({
  preload,
  ...props
}: SelectPrimitive.Item.Props & { readonly preload: Preload }) => (
  <SelectItem {...props} {...usePreloadIntent(preload)} />
);
