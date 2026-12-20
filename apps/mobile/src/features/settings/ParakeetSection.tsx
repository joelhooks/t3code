import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { subscribeAppActive } from "../../lib/appState";
import { jexParakeet, type ParakeetStatus } from "../../native/jexParakeet";
import { SettingsSection } from "./components/SettingsSection";

const engineNames = { apple: "Apple Speech", parakeet: "Parakeet V2 (Jex)" };

export function ParakeetSection(props: {
  engine: "apple" | "parakeet";
  onSelect: (engine: "apple" | "parakeet") => void;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<ParakeetStatus | null>(null);
  const [pending, setPending] = useState<"prepare" | "clear" | null>(null);
  const busy = pending !== null || status?.state === "downloading" || status?.state === "loading";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- native downloads and memory warnings outlive the settings screen
  useEffect(() => {
    let current = true;
    const refresh = () =>
      void jexParakeet.getStatus().then(
        (next) => {
          if (current) setStatus(next);
        },
        () => {
          if (current) setStatus(null);
        },
      );
    refresh();
    const active = subscribeAppActive(refresh);
    const warning = AppState.addEventListener("memoryWarning", refresh);
    const timer = busy ? setInterval(refresh, 500) : undefined;
    return () => {
      current = false;
      clearInterval(timer);
      active();
      warning.remove();
    };
  }, [busy]);

  const run = async (action: "prepare" | "clear") => {
    setPending(action);
    try {
      if (action === "clear") {
        await jexParakeet.clearModel();
        props.onSelect("apple");
      } else {
        await jexParakeet.prepare();
      }
    } catch {
      Dialog.alert(
        action === "clear"
          ? gt`Could not clear the speech model`
          : gt`Could not prepare the speech model`,
      );
    }
    setPending(null);
    void jexParakeet.getStatus().then(setStatus, () => setStatus(null));
  };

  const retry = status?.state === "low_memory" || status?.state === "not_prepared";
  const description = !status
    ? gt`Checking…`
    : status.state === "downloading"
      ? gt`Downloading ${{ percent: status.percent }}%`
      : status.state === "loading"
        ? status.compileDone && status.compileDone > 0
          ? `${gt`Loading…`} (${status.compileDone}/4)`
          : gt`Loading…`
        : status.state === "low_memory"
          ? gt`Low memory`
          : status.state === "missing"
            ? gt`Not downloaded`
            : status.state === "not_prepared"
              ? status.error
                ? `${gt`Unavailable`} (${status.error.slice(0, 60)})`
                : gt`Unavailable`
              : gt`Ready`;

  return (
    <SettingsSection
      title={gt`Speech engine`}
      footer={gt`Parakeet V2 recognizes English only. Apple Speech takes over if Parakeet is unavailable.`}
    >
      <ListChoiceRow
        label={engineNames.apple}
        selected={props.engine === "apple"}
        onPress={() => {
          props.onSelect("apple");
          void jexParakeet.unload().catch(() => {});
        }}
      />
      <ListChoiceRow
        label={engineNames.parakeet}
        separated
        selected={props.engine === "parakeet"}
        description={description}
        onPress={() => props.onSelect("parakeet")}
      />
      {pending !== "clear" && (status?.state === "missing" || retry || busy) ? (
        <ListActionRow
          label={retry ? gt`Retry` : gt`Download`}
          loading={busy}
          onPress={() => void run("prepare")}
        />
      ) : null}
      {status?.hasFiles && (!busy || pending === "clear") ? (
        <ListActionRow
          label={gt`Clear model`}
          loading={pending === "clear"}
          tone="danger"
          onPress={() => void run("clear")}
        />
      ) : null}
    </SettingsSection>
  );
}
