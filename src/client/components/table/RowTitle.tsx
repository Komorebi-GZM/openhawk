import type { ReactNode } from "react";

export const RowTitle = ({
  title,
  subtitle,
}: {
  readonly title: ReactNode;
  readonly subtitle: ReactNode;
}) => (
  <span className="oh-row-title">
    <span className="oh-row-name">{title}</span>
    <span className="oh-row-sub">{subtitle}</span>
  </span>
);
