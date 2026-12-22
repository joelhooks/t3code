import type { ReactNode } from "react";
import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { DecisionInboxScreen } from "../../decision-inbox/DecisionInboxScreen";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";

export function WorkspaceExtraTab(props: {
  readonly tab: Extract<NavigationTab, "inbox" | "usage" | "workflows">;
  readonly headerTrailing?: ReactNode;
  readonly headerMenus?: ReadonlyArray<AppBarMenu>;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "inbox" ? (
        <DecisionInboxScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen
          workspace
          headerTrailing={props.headerTrailing}
          headerMenus={props.headerMenus}
        />
      )}
    </>
  );
}
