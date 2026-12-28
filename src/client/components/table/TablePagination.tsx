import { CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";

import { btnClass, Spinner } from "@/client/components/optic";
import { PreloadedItem } from "@/client/components/PreloadedItem";
import {
  Select,
  SelectContent,
  SelectTrigger,
  SelectValue,
} from "@/client/components/ui/select";
import { PAGE_SIZES, pageOrNone } from "@/client/lib/search-params";

type Search = Record<string, unknown>;

const PAGER_BUTTON = `${btnClass("quiet", "sm")} o-icon-btn`;

const withPage =
  (param: string, page: number) =>
  (previous: Search): Search => ({ ...previous, [param]: pageOrNone(page) });

const PageLink = ({
  param,
  page,
  disabled,
  label,
  children,
}: {
  readonly param: string;
  readonly page: number;
  readonly disabled: boolean;
  readonly label: string;
  readonly children: ReactNode;
}) =>
  disabled ? (
    <button type="button" className={PAGER_BUTTON} aria-label={label} disabled>
      {children}
    </button>
  ) : (
    <Link
      to="."
      search={withPage(param, page)}
      aria-label={label}
      className={PAGER_BUTTON}
    >
      {children}
    </Link>
  );

const rangeOf = (page: number, size: number, rows: number): string => {
  const start = (page - 1) * size + 1;
  return `${start.toLocaleString()}–${(start + rows - 1).toLocaleString()}`;
};

const useStepBack = (
  param: string,
  page: number,
  empty: boolean,
  settled: boolean,
) => {
  const navigate = useNavigate();
  const steppedFrom = useRef<number | null>(null);
  useEffect(() => {
    if (!settled) {
      return;
    }
    if (!empty || page === 1) {
      steppedFrom.current = null;
      return;
    }
    const target = steppedFrom.current === null ? page - 1 : 1;
    steppedFrom.current = page;
    void navigate({ to: ".", search: withPage(param, target), replace: true });
  }, [empty, navigate, page, param, settled]);
};

const withSize =
  (param: string, pageParam: string, size: number) =>
  (previous: Search): Search => ({
    ...previous,
    [param]: size,
    [pageParam]: undefined,
  });

const PageSizeSelect = ({
  param,
  pageParam,
  size,
}: {
  readonly param: string;
  readonly pageParam: string;
  readonly size: number;
}) => {
  const navigate = useNavigate();
  return (
    <span className="oh-page-size">
      <span>Rows</span>
      <Select
        value={size}
        onValueChange={(value) => {
          const picked = PAGE_SIZES.find((option) => option === value);
          if (picked !== undefined) {
            void navigate({
              to: ".",
              search: withSize(param, pageParam, picked),
            });
          }
        }}
      >
        <SelectTrigger size="sm" aria-label="Rows per page">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {PAGE_SIZES.map((option) => (
            <PreloadedItem
              key={option}
              value={option}
              preload={async (router) =>
                router.preloadRoute({
                  to: ".",
                  search: withSize(param, pageParam, option),
                })
              }
            >
              {option}
            </PreloadedItem>
          ))}
        </SelectContent>
      </Select>
    </span>
  );
};

export const TablePagination = ({
  page,
  size,
  rows,
  hasNext,
  isLoading,
  pageParam = "page",
  sizeParam,
}: {
  readonly page: number;
  readonly size: number;
  readonly rows: number;
  readonly hasNext: boolean;
  readonly isLoading: boolean;
  readonly pageParam?: string;
  readonly sizeParam?: string;
}) => {
  useStepBack(pageParam, page, rows === 0, !isLoading);
  const hasPages = page > 1 || hasNext;
  const fits = !isLoading && rows <= PAGE_SIZES[0];
  if (!hasPages && (sizeParam === undefined || fits)) {
    return null;
  }
  return (
    <nav aria-label="Pages" className="o-res-foot">
      <span className="oh-range">
        {rows === 0 ? "" : rangeOf(page, size, rows)}
        {isLoading ? <Spinner /> : null}
      </span>
      <span className="o-right">
        {sizeParam === undefined ? null : (
          <PageSizeSelect param={sizeParam} pageParam={pageParam} size={size} />
        )}
        {hasPages ? (
          <span className="o-pager">
            <PageLink
              param={pageParam}
              page={page - 1}
              disabled={page === 1 || isLoading}
              label="Previous page"
            >
              <CaretLeftIcon aria-hidden />
            </PageLink>
            <span className="o-pg">{page.toLocaleString()}</span>
            <PageLink
              param={pageParam}
              page={page + 1}
              disabled={!hasNext || isLoading}
              label="Next page"
            >
              <CaretRightIcon aria-hidden />
            </PageLink>
          </span>
        ) : null}
      </span>
    </nav>
  );
};
