import type { ComponentProps } from "react";

import { SectionMessage } from "@/client/components/optic";

export const TileMessage = (props: ComponentProps<typeof SectionMessage>) => (
  <div className="text-(length:--o-t-sm)">
    <SectionMessage {...props} />
  </div>
);
