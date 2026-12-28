import { SquaresFourIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";

import {
  btnClass,
  PageFrame,
  PageHead,
  Panel,
  SectionMessage,
} from "@/client/components/optic";

import { ChartGhost } from "./ChartGhost.tsx";

export const DashboardUnavailable = ({
  projectId,
}: {
  readonly projectId: number;
}) => (
  <PageFrame head={<PageHead title="Dashboard" />}>
    <Panel>
      <SectionMessage
        icon={WarningCircleIcon}
        title="Dashboard unavailable"
        actions={
          <Link
            to="/project/$projectId"
            params={{ projectId }}
            className={btnClass("secondary", "sm")}
          >
            Open default dashboard
          </Link>
        }
      >
        Check the link or choose the default dashboard for this project.
      </SectionMessage>
    </Panel>
  </PageFrame>
);

export const EmptyBoard = () => (
  <Panel>
    <SectionMessage icon={SquaresFourIcon} title="No charts">
      Add a chart to see events, users or errors at a glance.
    </SectionMessage>
  </Panel>
);

export const MissingDashboard = () => (
  <Panel>
    <SectionMessage icon={SquaresFourIcon} title="No dashboard">
      Open People or Errors to explore this project’s activity.
    </SectionMessage>
  </Panel>
);

const GHOST_TILES = ["first", "second", "third", "fourth"];

export const LoadingTiles = () => (
  <div className="oh-tiles">
    {GHOST_TILES.map((tile) => (
      <div key={tile} className="oh-tile">
        <div className="oh-tile-head">
          <span className="o-ghost w-28" />
        </div>
        <div className="oh-tile-body h-62">
          <ChartGhost />
        </div>
      </div>
    ))}
  </div>
);
