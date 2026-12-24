import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { DesktopUpdateChannel, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { useGT, useMessages } from "gt-react";

import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  manualUpdateGuidance,
} from "../desktopUpdate.logic";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AboutVersionTitle } from "./AboutVersionTitle";
import { CliCommandSettingsRow } from "./CliCommandSettingsRow";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export type StandardDesktopUpdateState = Omit<DesktopUpdateState, "channel"> & {
  readonly channel: DesktopUpdateChannel;
};

function isStandardDesktopUpdateChannel(
  channel: DesktopUpdateState["channel"],
): channel is DesktopUpdateChannel {
  return channel === "latest" || channel === "nightly";
}

export function isStandardDesktopUpdateState(
  appVersion: string,
  updateState: DesktopUpdateState | null,
): updateState is StandardDesktopUpdateState | null {
  return (
    desktopUpdateChannelOf(appVersion) !== null &&
    (updateState === null || isStandardDesktopUpdateChannel(updateState.channel))
  );
}

export function ExternalVersionRow({
  updateState,
}: {
  readonly updateState: DesktopUpdateState | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const primaryPolicy = usePrimaryManagedPolicy();
  const updatesDenial = hasDesktopBridge
    ? managedUpdatesDenial(primaryPolicy, messages)
    : undefined;
  const disabledReason = getDesktopUpdateDisabledReason(updateState, updatesDenial, messages);
  const buttonTooltip =
    disabledReason !== null
      ? null
      : updateState
        ? getDesktopUpdateButtonTooltip(updateState, messages)
        : null;
  const description =
    updateState?.enabled === false && disabledReason === null
      ? messages(manualUpdateGuidance)
      : (disabledReason ?? gt`Current version of the application.`);

  return (
    <>
      <SettingsRow
        id={setting("app-version").id}
        title={<AboutVersionTitle />}
        description={description}
        managed={updatesDenial}
        control={
          <Tooltip>
            <TooltipTrigger
              render={
                <Button size="sm" variant="outline" disabled>
                  {gt`Check for Updates`}
                </Button>
              }
            />
            {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
          </Tooltip>
        }
      />
      {hasDesktopBridge ? <CliCommandSettingsRow /> : null}
    </>
  );
}
