import { Select as SelectPrimitive } from "@base-ui/react/select";
import { CaretUpDownIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";

import { projectAtom, projectsAtom } from "@/client/api/projects";
import { dataOf, useResult } from "@/client/api/use-result";
import { PreloadedItem } from "@/client/components/PreloadedItem";
import { ROW_FOCUS } from "@/client/components/SidebarRow";
import { Select, SelectContent } from "@/client/components/ui/select";
import { SidebarMenuButton, useSidebar } from "@/client/components/ui/sidebar";

export const ProjectSwitcher = ({
  projectId,
}: {
  readonly projectId: number;
}) => {
  const projects = dataOf(useResult(projectsAtom));
  const current = dataOf(useResult(projectAtom(projectId)));
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const list = projects ?? (current === undefined ? [] : [current]);
  return (
    <Select
      value={String(projectId)}
      readOnly={list.length === 0}
      onValueChange={(value) => {
        if (value !== null && Number(value) !== projectId) {
          setOpenMobile(false);
          void navigate({
            to: "/project/$projectId",
            params: { projectId: Number(value) },
          });
        }
      }}
    >
      <SidebarMenuButton
        className={cn(
          "cursor-pointer border border-sidebar-border bg-(--card) bg-clip-padding px-[11px] dark:bg-clip-border",
          ROW_FOCUS,
        )}
        title={current?.name}
        render={<SelectPrimitive.Trigger aria-label="Project" />}
      >
        <span className="min-w-0 flex-1 truncate">
          {current?.name ?? <span className="o-ghost w-24" />}
        </span>
        <CaretUpDownIcon aria-hidden className="size-3.5!" />
      </SidebarMenuButton>
      <SelectContent alignItemWithTrigger={false}>
        {list.map((project) => (
          <PreloadedItem
            key={project.id}
            value={String(project.id)}
            preload={async (router) =>
              router.preloadRoute({
                to: "/project/$projectId",
                params: { projectId: project.id },
              })
            }
          >
            <span className="whitespace-normal [overflow-wrap:anywhere]">
              {project.name}
            </span>
          </PreloadedItem>
        ))}
      </SelectContent>
    </Select>
  );
};
