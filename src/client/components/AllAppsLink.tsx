import { ArrowLeftIcon } from "@phosphor-icons/react";
import { useRouterState } from "@tanstack/react-router";

export const useGatewayUrl = (): string | null =>
  useRouterState({
    select: (state) => {
      const root = state.matches[0]?.loaderData;
      return root !== undefined && "gatewayUrl" in root
        ? root.gatewayUrl
        : null;
    },
  });

export const AllAppsLink = () => {
  const gatewayUrl = useGatewayUrl();
  return gatewayUrl === null ? null : (
    <a href={gatewayUrl} className="oh-all-apps">
      <ArrowLeftIcon aria-hidden />
      All apps
    </a>
  );
};
