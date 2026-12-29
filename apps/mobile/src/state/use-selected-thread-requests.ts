import * as Dialog from "../components/ui/Dialog";
import { useMessages, msg } from "gt-react-native";

import { useEnvironmentServerConfig } from "./entities";
import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "./question-attachments";
import {
  appendUnsentQuestionAttachments,
  moveQuestionAttachmentsToThread,
  resolveQuestionImagePreparations,
} from "./question-attachment-preparation";
import { scopedThreadKey } from "../lib/scopedEntities";
import {
  clearComposerDraft,
  composerDraftsAtom,
  getComposerDraftSnapshot,
  questionAttachmentDraftsAtom,
  setComposerDraftText,
} from "./use-composer-drafts";
import {
  composerAttachmentUploadsAtom,
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
} from "./composer-attachment-uploads";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";

import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { recordQuestionAnswer } from "@t3tools/client-runtime/cartridges";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  type PendingThreadRequests,
  type ThreadUserInputQuestion,
  appendUnsentAnswers,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  questionAnswerModel,
  resolvedQuestionDraftKeys,
  seedUserInputDraftAnswers,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails, threadEnvironment } from "./threads";
import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  normalizeSelectedOptionValues,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import { appAtomRegistry } from "./atom-registry";
import { useSelectedThreadPendingRequests } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { useAtomCommand } from "./use-atom-command";
import { readEnvironmentScope } from "./session";

const EMPTY_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

const userInputDraftsByRequestKeyAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:user-input-drafts"));

// Writes start from the suggested answer the user was looking at.
function seededDraft(
  drafts: Record<string, PendingUserInputDraftAnswer> | undefined,
  question: ThreadUserInputQuestion,
): PendingUserInputDraftAnswer | undefined {
  return seedUserInputDraftAnswers([question], drafts ?? {})[question.id];
}

function setUserInputDraftOption(
  requestKey: string,
  question: ThreadUserInputQuestion,
  value: string,
) {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const draft = seededDraft(current[requestKey], question);
  const next = togglePendingUserInputOptionSelection(question, draft, value);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: { ...current[requestKey], [question.id]: next },
  });
  return {
    displaced: displacedCustomAnswer(draft, next),
    selected: isPendingUserInputOptionSelected(question, next, value),
  };
}

function setUserInputDraftCustomAnswer(
  requestKey: string,
  question: ThreadUserInputQuestion,
  customAnswer: string,
): void {
  const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  appAtomRegistry.set(userInputDraftsByRequestKeyAtom, {
    ...current,
    [requestKey]: {
      ...current[requestKey],
      [question.id]: setPendingUserInputCustomAnswer(
        question,
        seededDraft(current[requestKey], question),
        customAnswer,
      ),
    },
  });
}

/** Drops a thread's answer and attachment drafts for every request outside `pendingRequestIds`. */
function pruneResolvedRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  pendingRequestIds: ReadonlyArray<RuntimeRequestId>,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId> = [],
): void {
  const drafts = appAtomRegistry.get(userInputDraftsByRequestKeyAtom);
  const prunedDrafts = pruneResolvedUserInputDrafts(
    drafts,
    environmentId,
    threadId,
    pendingRequestIds,
  );
  if (prunedDrafts !== drafts) appAtomRegistry.set(userInputDraftsByRequestKeyAtom, prunedDrafts);

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const attachmentDrafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const counts = { ...appAtomRegistry.get(questionAttachmentPreparationAtom) };
  let changed = false;
  const resolved = resolvedQuestionDraftKeys(
    new Set([...Object.keys(attachmentDrafts), ...Object.keys(counts)]),
    prefix,
    pendingRequestIds,
  );
  const discard = new Set(resolvedQuestionDraftKeys(resolved, prefix, unansweredRequestIds));
  const threadKey = scopedThreadKey(environmentId, threadId);
  for (const key of resolved) {
    resolveQuestionImagePreparations(key, discard.has(key) ? null : threadKey);
    if (attachmentDrafts[key]) clearComposerDraft(key);
    if (key in counts) {
      delete counts[key];
      changed = true;
    }
  }
  if (changed) appAtomRegistry.set(questionAttachmentPreparationAtom, counts);
}

/**
 * A question closed by Stop, a provider timeout or a dismissal never sent
 * its typed answers or attachments, so they move to the thread's own draft before pruning.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  if (unansweredRequestIds.length === 0) return;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const unsentAnswers = unsentCustomAnswers(
    appAtomRegistry.get(userInputDraftsByRequestKeyAtom),
    environmentId,
    threadId,
    unansweredRequestIds,
  );
  if (unsentAnswers.length > 0) {
    setComposerDraftText(
      threadKey,
      appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, unsentAnswers),
    );
  }

  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const drafts = appAtomRegistry.get(questionAttachmentDraftsAtom(prefix));
  const otherRequestKeys = new Set(
    resolvedQuestionDraftKeys(Object.keys(drafts), prefix, unansweredRequestIds),
  );
  const attachments = Object.entries(drafts).flatMap(([key, draft]) =>
    otherRequestKeys.has(key) ? [] : draft.attachments,
  );
  // Whatever the caps rejected here would be deleted.
  appendUnsentQuestionAttachments(threadKey, attachments, { uncapped: true });
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests that resolved meanwhile.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
  pruneResolvedRequestDrafts(environmentId, threadId, pendingRequestIds, unansweredRequestIds);
});

/**
 * Drops `answeredRequestId`'s drafts as soon as the server accepts the
 * response, before the projection push that resolves it lands.
 */
function collectAnsweredRequestDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  answeredRequestId: RuntimeRequestId,
) {
  const current = appAtomRegistry.get(
    environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
  );
  // Missing detail is not resolution.
  if (current === null) return;
  pruneResolvedRequestDrafts(
    environmentId,
    threadId,
    [...current.approvals, ...current.userInputs]
      .map((request) => request.requestId)
      .filter((requestId) => requestId !== answeredRequestId),
  );
}

export interface QuestionSubmission {
  readonly optionTaps: number;
  readonly elapsedMs: number;
  readonly expectedOption?: string;
  readonly skip?: true;
}

export function useSelectedThreadRequests() {
  const m = useMessages();
  const respondToApproval = useAtomCommand(
    threadEnvironment.respondToApproval,
    "thread approval response",
  );
  const respondToUserInput = useAtomCommand(
    threadEnvironment.respondToUserInput,
    "thread user input response",
  );
  const dismissUserInput = useAtomCommand(
    threadEnvironment.dismissUserInput,
    "thread user input dismissal",
  );
  const { selectedThread: selectedThreadShell } = useThreadSelection();
  const pendingRequests = useSelectedThreadPendingRequests();
  const userInputDraftsByRequestKey = useAtomValue(userInputDraftsByRequestKeyAtom);
  const userInputResponsesInFlight = useRef(new Set<string>());
  const [respondingApprovalId, setRespondingApprovalId] = useState<RuntimeRequestId | null>(null);
  const [respondingUserInputId, setRespondingUserInputId] = useState<RuntimeRequestId | null>(null);

  const activePendingApprovals = pendingRequests?.approvals ?? EMPTY_PENDING_REQUESTS.approvals;
  const activePendingApproval = activePendingApprovals[0] ?? null;
  const activePendingUserInputs = pendingRequests?.userInputs ?? EMPTY_PENDING_REQUESTS.userInputs;
  const activePendingUserInput = activePendingUserInputs[0] ?? null;
  const questionServerConfig = useEnvironmentServerConfig(
    activePendingUserInput ? (selectedThreadShell?.environmentId ?? null) : null,
  );
  const attachmentDrafts = useAtomValue(
    questionAttachmentDraftsAtom(
      selectedThreadShell
        ? questionAttachmentDraftPrefix(selectedThreadShell.environmentId, selectedThreadShell.id)
        : "",
    ),
  );
  const preparationCounts = useAtomValue(questionAttachmentPreparationAtom);
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const activeRequestKey =
    activePendingUserInput && selectedThreadShell
      ? userInputDraftKey(
          selectedThreadShell.environmentId,
          selectedThreadShell.id,
          activePendingUserInput.requestId,
        )
      : null;
  const activePendingUserInputAnswerDrafts =
    activePendingUserInput && activeRequestKey
      ? seedUserInputDraftAnswers(
          activePendingUserInput.questions,
          userInputDraftsByRequestKey[activeRequestKey] ?? {},
        )
      : {};
  const activePendingUserInputDrafts =
    activePendingUserInput && selectedThreadShell
      ? Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const key = questionAttachmentDraftKey(
              selectedThreadShell.environmentId,
              selectedThreadShell.id,
              activePendingUserInput.requestId,
              question.id,
            );
            const attachments = attachmentDrafts[key]?.attachments ?? [];
            const uploadInput = {
              environmentId: selectedThreadShell.environmentId,
              attachments,
              serverConfig: questionServerConfig,
              states: uploadStates,
            };
            return [
              question.id,
              {
                ...activePendingUserInputAnswerDrafts[question.id],
                attachmentCount: attachments.length,
                attachmentsBlocked:
                  (attachments.length > 0 && questionServerConfig === null) ||
                  (preparationCounts[key] ?? 0) > 0 ||
                  composerAttachmentsStillUploading(uploadInput) ||
                  composerAttachmentUploadBlockReason(
                    {
                      ...uploadInput,
                      connected: true,
                    },
                    m,
                  ) !== null,
              },
            ];
          }),
        )
      : {};
  const activePendingUserInputAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingUserInputDrafts)
    : null;

  const onSelectUserInputOption = (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => {
    if (!selectedThreadShell || requestId !== activePendingUserInput?.requestId) {
      return false;
    }

    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    // The option replaces the custom answer, which can be attachments alone. Left on the
    // question they would be sent with the option, so they move to the thread's own draft,
    // and the option is not taken while they cannot: still being prepared, or no room.
    if (question.allowCustomAnswer !== false) {
      const key = questionAttachmentDraftKey(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) {
        Dialog.alert(m(msg("Attachments are not ready")));
        return false;
      }
      if (
        !moveQuestionAttachmentsToThread(
          key,
          scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id),
        )
      ) {
        Dialog.alert(m(msg("Too many attachments")));
        return false;
      }
    }
    // The typed text is the user's own words: keep it in the thread's draft, not nowhere.
    const { displaced, selected } = setUserInputDraftOption(requestKey, question, value);
    if (displaced) {
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      setComposerDraftText(
        threadKey,
        appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, [displaced]),
      );
    }
    return selected;
  };

  const onChangeUserInputCustomAnswer = (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => {
    const question = activePendingUserInputs
      .find((request) => request.requestId === requestId)
      ?.questions.find((entry) => entry.id === questionId);
    if (!selectedThreadShell || !question) {
      return;
    }

    const requestKey = userInputDraftKey(
      selectedThreadShell.environmentId,
      selectedThreadShell.id,
      requestId,
    );
    setUserInputDraftCustomAnswer(requestKey, question, customAnswer);
  };

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (
      !selectedThreadShell ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (
      activePendingApprovals.find((approval) => approval.requestId === requestId)
        ?.responseCapability !== "live"
    ) {
      return;
    }

    setRespondingApprovalId(requestId);
    const result = await respondToApproval({
      environmentId: selectedThreadShell.environmentId,
      input: {
        threadId: selectedThreadShell.id,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    });
    setRespondingApprovalId((current) => (current === requestId ? null : current));
    return result;
  };

  const runUserInputCommand = async <A, E>(
    failureTitle: string,
    execute: () => Promise<AtomCommandResult<A, E>>,
  ) => {
    if (
      !activePendingUserInput ||
      !activeRequestKey ||
      userInputResponsesInFlight.current.has(activeRequestKey)
    )
      return;
    const { requestId } = activePendingUserInput;
    userInputResponsesInFlight.current.add(activeRequestKey);
    setRespondingUserInputId(requestId);
    const attempt = await settlePromise(execute);
    userInputResponsesInFlight.current.delete(activeRequestKey);
    setRespondingUserInputId((current) => (current === requestId ? null : current));
    const result = attempt._tag === "Success" ? attempt.value : attempt;
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        m(failureTitle),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      );
    }
    return result;
  };

  const onSubmitUserInput = async (submission?: QuestionSubmission) => {
    if (
      !selectedThreadShell ||
      !activePendingUserInput ||
      !activeRequestKey ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    const { environmentId, id: threadId } = selectedThreadShell;
    const request = appAtomRegistry.get(
      environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
    )?.userInputs[0];
    if (
      request?.requestId !== activePendingUserInput.requestId ||
      request.responseCapability === "not_resumable"
    )
      return;
    // A press can update the draft before React commits a new submit handler.
    const drafts: Record<string, PendingUserInputDraftAnswer> = seedUserInputDraftAnswers(
      request.questions,
      appAtomRegistry.get(userInputDraftsByRequestKeyAtom)[activeRequestKey] ?? {},
    );
    const expectedOption = submission?.expectedOption;
    const first = request.questions[0];
    // A delayed tap must never submit a replacement answer or turn a lost tick into Skip.
    if (
      expectedOption !== undefined &&
      (!first ||
        request.questions.length !== 1 ||
        first.multiSelect ||
        !isPendingUserInputOptionSelected(first, drafts[first.id], expectedOption))
    )
      return;
    const attachmentsByQuestionId = new Map<
      string,
      import("@t3tools/contracts/providerPolicy").UserInputAttachments[string]
    >();
    for (const question of request.questions) {
      const key = questionAttachmentDraftKey(
        selectedThreadShell.environmentId,
        selectedThreadShell.id,
        activePendingUserInput.requestId,
        question.id,
      );
      if ((appAtomRegistry.get(questionAttachmentPreparationAtom)[key] ?? 0) > 0) return;
      const attachments = appAtomRegistry.get(composerDraftsAtom)[key]?.attachments ?? [];
      if (attachments.length === 0) continue;
      const uploadInput = {
        environmentId,
        attachments,
        serverConfig: questionServerConfig,
        states: appAtomRegistry.get(composerAttachmentUploadsAtom),
      };
      if (
        !questionServerConfig ||
        composerAttachmentsStillUploading(uploadInput) ||
        composerAttachmentUploadBlockReason({ ...uploadInput, connected: true }, m) !== null
      )
        return;
      if (
        attachments.some(
          (attachment) =>
            !attachment.uploadedAttachmentId ||
            attachment.uploadEnvironmentId !== selectedThreadShell.environmentId,
        )
      ) {
        Dialog.alert(
          m(msg("Attachments are not ready")),
          m(msg("Wait for uploads to finish, or retry failed uploads.")),
        );
        return;
      }
      attachmentsByQuestionId.set(
        question.id,
        attachments.map((attachment) => ({
          type: attachment.type,
          id: attachment.uploadedAttachmentId!,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        })),
      );
    }
    const answers = buildPendingUserInputAnswers(
      request.questions,
      Object.fromEntries(
        request.questions.map(({ id }) => [
          id,
          { ...drafts[id], attachmentCount: attachmentsByQuestionId.get(id)?.length ?? 0 },
        ]),
      ),
    );
    if (answers === null) return;
    // A draft cleared between render and press must never turn Submit into Skip.
    const isSkip = Object.keys(answers).length === 0;
    if (isSkip && (request.dismissible || !submission?.skip)) return;
    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const pick = appAtomRegistry.get(composerDraftsAtom)[threadKey]?.modelSelection;
    const result = await runUserInputCommand(msg("Could not send the answer"), () => {
      // Count dispatches, including failed attempts and manual retries. Never include answer content.
      recordQuestionAnswer({
        sentBy: expectedOption !== undefined ? "option" : isSkip ? "skip" : "submit",
        optionTaps: submission?.optionTaps ?? 0,
        choiceSet: request.questions.some(
          (question) =>
            normalizeSelectedOptionValues(question, drafts[question.id]?.selectedOptionValues)
              .length > 0,
        ),
        elapsedMs: submission?.elapsedMs ?? 0,
        optionCount: request.questions.reduce(
          (count, question) => count + question.options.length,
          0,
        ),
      });
      return respondToUserInput({
        environmentId,
        input: {
          threadId,
          requestId: request.requestId,
          answers,
          ...questionAnswerModel(request, selectedThreadShell.modelSelection, pick),
          ...(attachmentsByQuestionId.size > 0
            ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
            : {}),
        },
      });
    });
    if (result?._tag === "Success") {
      collectAnsweredRequestDrafts(environmentId, threadId, request.requestId);
    }
    return result;
  };

  const onDismissUserInput = async () => {
    if (
      !selectedThreadShell ||
      !activePendingUserInput ||
      !readEnvironmentScope(selectedThreadShell.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }

    return runUserInputCommand(msg("The request failed."), () =>
      dismissUserInput({
        environmentId: selectedThreadShell.environmentId,
        input: {
          threadId: selectedThreadShell.id,
          requestId: activePendingUserInput.requestId,
        },
      }),
    );
  };

  return {
    activePendingApproval,
    activePendingApprovals,
    activePendingUserInput,
    activePendingUserInputDrafts,
    activePendingUserInputAnswers,
    respondingApprovalId,
    respondingUserInputId,
    onRespondToApproval,
    onSelectUserInputOption,
    onChangeUserInputCustomAnswer,
    onSubmitUserInput,
    onDismissUserInput,
  };
}
