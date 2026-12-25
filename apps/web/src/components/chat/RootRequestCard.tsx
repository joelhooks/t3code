import { useAtomValue } from "@effect/atom-react";
import {
  ROOT_REQUEST_DECLINE_NOTE,
  ROOT_REQUEST_ELSEWHERE,
  ROOT_REQUEST_TITLE,
  rootRequestAnswerInput,
  rootRequestAsked,
  rootRequestCommand,
  rootRequestDisplay,
  rootRequestFailureMessage,
  rootRequestSavedCopyNote,
  rootRequestText,
  type RootRequestItem,
} from "@t3tools/client-runtime/root-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  FingerprintIcon,
  LockIcon,
  MinusIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { rootRequestAtoms } from "../../state/rootRequests";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { WorkLogRow } from "./WorkLog";

/** A root command an agent asks for. Only the iPhone can approve it; anyone here can say no. */
export function RootRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: RootRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly timestampFormat: TimestampFormat;
}) {
  const messages = useMessages();
  const { item } = props;
  const copy = useAtomValue(
    rootRequestAtoms.savedCopyAtom(
      { environmentId: props.environmentId, threadId: item.threadId },
      props.visibility,
    ),
  );
  const formatTime = (iso: string) =>
    formatDayAwareTimestamp(iso, props.timestampFormat, undefined, undefined, messages);
  const display = rootRequestDisplay(item, props.visibility, messages);
  const asked = rootRequestAsked(item, formatTime, messages);
  const copyNote = rootRequestSavedCopyNote(copy, item, formatTime, messages);
  if (display.kind === "pending") {
    return (
      <PendingRootRequest
        environmentId={props.environmentId}
        item={item}
        notes={[asked, copyNote]}
      />
    );
  }
  const Icon =
    display.kind === "pending-elsewhere"
      ? LockIcon
      : display.outcome === "ran" || display.outcome === "running"
        ? CheckIcon
        : display.outcome === "failed"
          ? CircleAlertIcon
          : display.outcome === "unknown"
            ? CircleHelpIcon
            : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      wrapLabel
      label={
        <>
          <code dir="ltr">{rootRequestCommand(item)}</code> ·{" "}
          {asked === null ? null : `${asked} · `}
          {display.label}
          {display.kind === "ended" && display.why !== undefined ? ` · ${display.why}` : null}
          {copyNote === null ? null : <span className="block">{copyNote}</span>}
        </>
      }
    />
  );
}

function PendingRootRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: RootRequestItem;
  readonly notes: ReadonlyArray<string | null>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const answer = useAtomCommand(serverEnvironment.answerRootRequest, {
    label: "answer root request",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(
    serverEnvironment.answerRootRequest.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const decline = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: rootRequestAnswerInput(props.item, { type: "decline" }),
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(
      rootRequestFailureMessage(
        squashAtomCommandFailure(result),
        appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(props.environmentId)),
        messages,
      ),
    );
  };

  return (
    <section
      data-v2-item-type={props.item.type}
      aria-label={messages(ROOT_REQUEST_TITLE)}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        <FingerprintIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          {messages(ROOT_REQUEST_TITLE)}
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-3.5 pt-3 pb-2.5">
        <code dir="ltr" className="min-w-0 text-sm wrap-anywhere text-foreground">
          {rootRequestCommand(props.item)}
        </code>
        {props.item.reason.trim() === "" ? null : (
          <p className="min-w-0 text-sm wrap-anywhere text-muted-foreground">
            {rootRequestText(props.item.reason)}
          </p>
        )}
        {props.notes.map((note) =>
          note === null ? null : (
            <p key={note} className="min-w-0 text-xs text-muted-foreground">
              {note}
            </p>
          ),
        )}
        {error === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            {messages(ROOT_REQUEST_ELSEWHERE)} {messages(ROOT_REQUEST_DECLINE_NOTE)}
          </p>
          <Button
            type="button"
            variant="ghost-muted"
            disabled={submitting || !canAnswer}
            onClick={() => void decline()}
          >
            {gt({ context: "verb, refuses the root command" })`Decline`}
          </Button>
        </div>
      </div>
    </section>
  );
}
