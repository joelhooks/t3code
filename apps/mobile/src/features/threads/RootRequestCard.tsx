import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  ROOT_REQUEST_DECLINE_NOTE,
  ROOT_REQUEST_ELSEWHERE,
  ROOT_REQUEST_TITLE,
  rootRequestAnswerInput,
  rootRequestAsked,
  rootRequestCommand,
  rootRequestDisplay,
  rootRequestSavedCopyNote,
  rootRequestText,
  sentRootApprovalMessage,
  touchNeedsSetup,
  touchRefusalMessage,
  type RootRequestItem,
  type RootRequestSavedCopy,
} from "@t3tools/client-runtime/root-request";
import { approveRootRequest, declineRootRequest } from "@t3tools/client-runtime/state/root-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { RootRequestAnswerInput } from "@t3tools/contracts/rootRequest";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { touchSudo } from "../../native/touchSudo";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { expiredRootRequestAtom, rootRequestAtoms } from "../../state/rootRequests";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { openSettings } from "../settings/settings-navigation";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/** A root command an agent asks for. On an iPhone with Touch ID it opens the native sheet. */
export function RootRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const formatTime = useMessageTimeFormatter();
  const { item, visibility } = props.projectedItem;
  const copy = useAtomValue(
    rootRequestAtoms.savedCopyAtom(
      { environmentId: props.environmentId, threadId: item.threadId },
      visibility,
    ),
  );
  if (item.type !== "root_request") return null;
  const display = rootRequestDisplay(item, visibility, m);
  const asked = rootRequestAsked(item, formatTime, m);
  const copyNote = rootRequestSavedCopyNote(copy, item, formatTime, m);
  if (display.kind === "pending") {
    return (
      <PendingRootRequest
        key={item.id}
        environmentId={props.environmentId}
        item={item}
        asked={asked}
        copy={copy}
        copyNote={copyNote}
      />
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? { ios: "lock", android: "lock" }
      : display.outcome === "ran" || display.outcome === "running"
        ? "checkmark"
        : display.outcome === "failed"
          ? "exclamationmark.circle"
          : display.outcome === "unknown"
            ? "questionmark.circle.fill"
            : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-start gap-2 px-1 py-2">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <View className="flex-1 gap-0.5">
        <Text className="font-mono text-sm text-foreground-muted">{rootRequestCommand(item)}</Text>
        <Text className="font-sans text-sm text-foreground-muted">
          {asked === null ? null : `${asked} · `}
          {display.label}
          {display.kind === "ended" && display.why !== undefined ? ` · ${display.why}` : null}
        </Text>
        {copyNote === null ? null : (
          <Text className="font-sans text-sm text-foreground-muted">{copyNote}</Text>
        )}
      </View>
    </View>
  );
}

function PendingRootRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: RootRequestItem;
  readonly asked: string | null;
  readonly copy: RootRequestSavedCopy | null;
  readonly copyNote: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { item } = props;
  const answer = useAtomCommand(serverEnvironment.answerRootRequest, {
    label: "answer root request",
    reportFailure: false,
    reportDefect: false,
  });
  const canAnswer = useAtomValue(
    serverEnvironment.answerRootRequest.permissionAtom(props.environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expiredAtom = expiredRootRequestAtom(item.id);
  const expired = useAtomValue(expiredAtom);
  const [needsSetup, setNeedsSetup] = useState(false);
  // Kept while the machine can't be reached, also when the card closes, so that one touch is enough.
  const sentAtom = rootRequestAtoms.sentApprovalAtom(item.id);
  const sent = useAtomValue(sentAtom);
  const signature = sent?.signature ?? null;
  // Sent, and the machine hasn't had the chance to answer or its answer isn't on the card yet.
  const onItsWay = sent?.state === "sending" || sent?.state === "accepted";
  const problem =
    error ??
    (expired ? touchRefusalMessage("expired", m) : sentRootApprovalMessage(sent, props.copy, m));
  const inFlight = useRef(false);

  const once = async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    await work().finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const answering = {
    registry: appAtomRegistry,
    sentAtom,
    send: (reply: RootRequestAnswerInput["answer"]) =>
      answer({
        environmentId: props.environmentId,
        input: rootRequestAnswerInput(item, reply),
      }),
    phase: () =>
      appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(props.environmentId)),
    resolve: m,
  };
  const decline = async () => setError(await declineRootRequest(answering));
  const sendApproval = async (signature: string) =>
    setError(await approveRootRequest({ ...answering, signature }));
  const approve = async () => {
    if (signature !== null) return sendApproval(signature);
    if (item.request === undefined || touchSudo === null) return;
    const result = await touchSudo.approve(item.request);
    if ("refusal" in result) {
      setNeedsSetup(touchNeedsSetup(result.refusal));
      if (result.refusal === "expired") appAtomRegistry.set(expiredAtom, true);
      else setError(touchRefusalMessage(result.refusal, m));
      return;
    }
    await sendApproval(result.signature);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-2">
        <Text className="font-t3-bold text-base text-foreground">{m(ROOT_REQUEST_TITLE)}</Text>
        <Text className="font-mono text-sm leading-5 text-foreground" selectable>
          {rootRequestCommand(item)}
        </Text>
        {item.reason.trim() === "" ? null : (
          <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
            {rootRequestText(item.reason)}
          </Text>
        )}
        {props.asked === null ? null : (
          <Text className="font-sans text-sm text-foreground-muted">{props.asked}</Text>
        )}
        {props.copyNote === null ? null : (
          <Text className="font-sans text-sm text-foreground-muted">{props.copyNote}</Text>
        )}
      </View>
      {problem === null ? null : (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {problem}
        </Text>
      )}
      {touchSudo === null ? (
        <Text className="font-sans text-sm text-foreground-muted">{m(ROOT_REQUEST_ELSEWHERE)}</Text>
      ) : expired ? null : needsSetup ? (
        <Button
          label={gt`Set up this iPhone`}
          tone="primary"
          fullWidth
          onPress={() => openSettings(navigation, "SettingsRootCommands")}
        />
      ) : (
        <Button
          label={signature === null ? gt`Review` : gt`Send again`}
          tone="primary"
          fullWidth
          loading={busy || (onItsWay && problem === null)}
          disabled={!canAnswer}
          onPress={() => void once(approve)}
        />
      )}
      <Button
        label={gt({ context: "verb, refuses the root command" })`Decline`}
        tone="text"
        fullWidth
        disabled={busy || !canAnswer || onItsWay}
        onPress={() => void once(decline)}
      />
      <Text className="text-center font-sans text-xs text-foreground-muted">
        {m(ROOT_REQUEST_DECLINE_NOTE)}
      </Text>
    </View>
  );
}
