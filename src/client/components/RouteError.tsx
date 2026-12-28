import { MagnifyingGlassIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type {
  ErrorComponentProps,
  NotFoundRouteProps,
} from "@tanstack/react-router";
import { Link, useLocation, useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { projectsAtom } from "@/client/api/projects";
import {
  canRetry,
  failureText,
  loadFailure,
  statusTitle,
} from "@/client/api/request";
import type { LoadFailure } from "@/client/api/request";
import { dataOf, useResult } from "@/client/api/use-result";
import { BareShell } from "@/client/components/AppShell";
import {
  Btn,
  btnClass,
  PageFrame,
  PageHead,
  Panel,
  SectionMessage,
} from "@/client/components/optic";
import type { NavItem } from "@/client/navigation/items";
import { navItems, settingsNavItem } from "@/client/navigation/items";

const PROJECT_ROUTE = "/project/$projectId";

const NOUNS: Readonly<Record<string, string>> = {
  People: "person",
  Recordings: "recording",
  Errors: "error",
};

type Place =
  | { readonly kind: "outside" }
  | {
      readonly kind: "area";
      readonly projectId: number;
      readonly item: NavItem | undefined;
      readonly noun: string | undefined;
    };

const AREAS = [...navItems, settingsNavItem];

const placeOf = (pathname: string): Place => {
  const [first, id, area, detail, ...rest] = pathname
    .split("/")
    .filter(Boolean);
  const projectId = Number(id);
  if (first !== "project" || !Number.isInteger(projectId) || projectId <= 0) {
    return { kind: "outside" };
  }
  const item =
    area === undefined
      ? navItems[0]
      : AREAS.find((each) => each.to === `${PROJECT_ROUTE}/${area}`);
  return {
    kind: "area",
    projectId,
    item,
    noun:
      item === undefined || detail === undefined || rest.length > 0
        ? undefined
        : NOUNS[item.label],
  };
};

const usePlace = () =>
  placeOf(useLocation({ select: (location) => location.pathname }));

const capitalized = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const AreaLink = ({
  projectId,
  item,
  className,
  children,
}: {
  readonly projectId: number;
  readonly item: NavItem;
  readonly className: string;
  readonly children: ReactNode;
}) => (
  <Link to={item.to} params={{ projectId }} className={className}>
    {children}
  </Link>
);

const AreaHead = ({
  place,
  title,
}: {
  readonly place: Extract<Place, { readonly kind: "area" }>;
  readonly title: string;
}) => {
  if (place.item === undefined) {
    return <PageHead title={title} />;
  }
  if (place.noun === undefined) {
    return <PageHead title={place.item.label} />;
  }
  return (
    <PageHead
      title={title}
      parent={
        <AreaLink
          projectId={place.projectId}
          item={place.item}
          className="o-crumb-link"
        >
          {place.item.label}
        </AreaLink>
      }
    />
  );
};

const StatePage = ({
  place,
  title,
  children,
}: {
  readonly place: Place;
  readonly title: string;
  readonly children: ReactNode;
}) => {
  const panel = <Panel className="text-(length:--o-t-sm)">{children}</Panel>;
  if (place.kind === "outside") {
    return (
      <BareShell>
        <PageHead title={title} />
        {panel}
      </BareShell>
    );
  }
  return (
    <PageFrame head={<AreaHead place={place} title={title} />}>
      {panel}
    </PageFrame>
  );
};

const Missing = ({ place }: { readonly place: Place }) => {
  if (
    place.kind === "area" &&
    place.item !== undefined &&
    place.noun !== undefined
  ) {
    return (
      <StatePage place={place} title={`${capitalized(place.noun)} not found`}>
        <SectionMessage
          size="page"
          icon={MagnifyingGlassIcon}
          title={`No ${place.noun} with this ID`}
          actions={
            <AreaLink
              projectId={place.projectId}
              item={place.item}
              className={btnClass("secondary", "sm")}
            >
              {`Back to ${place.item.label.toLowerCase()}`}
            </AreaLink>
          }
        >
          Check the link. It may be wrong or out of date.
        </SectionMessage>
      </StatePage>
    );
  }
  return (
    <StatePage
      place={place.kind === "area" ? { ...place, item: undefined } : place}
      title="Page not found"
    >
      <SectionMessage
        size="page"
        icon={MagnifyingGlassIcon}
        title="No page at this address"
        actions={
          place.kind === "area" ? (
            <Link
              to={PROJECT_ROUTE}
              params={{ projectId: place.projectId }}
              className={btnClass("secondary", "sm")}
            >
              Back to dashboard
            </Link>
          ) : (
            <Link to="/" className={btnClass("secondary", "sm")}>
              Go to OpenHawk
            </Link>
          )
        }
      >
        Check the link. It may be wrong or out of date.
      </SectionMessage>
    </StatePage>
  );
};

const ProjectList = () => {
  const projects = dataOf(useResult(projectsAtom)) ?? [];
  return (
    <nav aria-label="Your projects" className="flex flex-wrap gap-2">
      <Link to="/" className={btnClass("secondary", "sm")}>
        Go to OpenHawk
      </Link>
      {projects.map((project) => (
        <Link
          key={project.id}
          to={PROJECT_ROUTE}
          params={{ projectId: project.id }}
          className={btnClass("secondary", "sm")}
        >
          {project.name}
        </Link>
      ))}
    </nav>
  );
};

const ProjectMissing = () => (
  <StatePage place={{ kind: "outside" }} title="Project not found">
    <SectionMessage
      size="page"
      icon={MagnifyingGlassIcon}
      title="No project with this ID"
      actions={<ProjectList />}
    >
      Check the link, or open one of your projects.
    </SectionMessage>
  </StatePage>
);

const isMissing = (failure: LoadFailure) =>
  failure.kind === "missing" ||
  (failure.kind === "refused" && failure.status === 400);

export const RouteError = ({ error }: ErrorComponentProps) => {
  const router = useRouter();
  const place = usePlace();
  const failure = loadFailure(error);
  if (isMissing(failure)) {
    return <Missing place={place} />;
  }
  return (
    <StatePage
      place={place}
      title={
        place.kind === "area" && place.noun !== undefined
          ? capitalized(place.noun)
          : "OpenHawk"
      }
    >
      <SectionMessage
        size="page"
        icon={WarningCircleIcon}
        tone="bad"
        title="This page didn't load"
        actions={
          canRetry(failure) ? (
            <Btn
              size="sm"
              onClick={() => {
                void router.invalidate();
              }}
            >
              Try again
            </Btn>
          ) : undefined
        }
      >
        <span title={statusTitle(failure)}>{failureText(failure)}</span>
      </SectionMessage>
    </StatePage>
  );
};

export const PROJECT_MISSING = "project-missing";

export const RouteNotFound = ({ data }: NotFoundRouteProps) => {
  const place = usePlace();
  return data === PROJECT_MISSING ? (
    <ProjectMissing />
  ) : (
    <Missing place={place} />
  );
};
