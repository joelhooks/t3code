import { useAtomValue } from "@effect/atom-react";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { RowPressable } from "../../../components/ui/RowPressable";
import { isModelSelectionUnavailable } from "../../../lib/modelOptions";
import { scopedProjectKey, scopedThreadKey } from "../../../lib/scopedEntities";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { usePaletteThreadShells, useProjects, useServerConfigs } from "../../../state/entities";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "../../../state/pending-thread-creation";
import { useEnvironmentsWithScope } from "../../../state/session";
import { environmentShell } from "../../../state/shell";
import { threadOpens } from "../../../state/threadOpens";
import { useThreadOutboxMessages } from "../../../state/use-thread-outbox";
import { useWorkspaceEnvironments } from "../../../state/workspace";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";

function useRecentDestinations(scope: EnvironmentId | null) {
  const environments = useWorkspaceEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const liveHosts = useMemo(
    () =>
      Atom.make((get) => {
        const live = new Map<EnvironmentId, string>();
        for (const host of environments) {
          const id = host.environmentId;
          if (
            (scope === null || id === scope) &&
            host.isEnabled &&
            host.connectionState === "connected" &&
            !host.awaitingApproval &&
            writable.has(id) &&
            get(environmentShell.statusAtom(id)) === "live"
          ) {
            live.set(id, host.environmentLabel.trim() || id);
          }
        }
        return live;
      }),
    [environments, scope, writable],
  );
  const hosts = useAtomValue(liveHosts);
  const configs = useServerConfigs();
  const projects = new Map(
    useProjects()
      .filter((project) => !project.archivedAt)
      .map((project) => [scopedProjectKey(project.environmentId, project.id), project.title]),
  );
  const queuedMessagesByThreadKey = useThreadOutboxMessages();
  const outcomes = useAtomValue(pendingThreadCreationOutcomesAtom);
  const threads = usePaletteThreadShells();

  return filterSearchableThreads(threads)
    .flatMap((thread) => {
      const { environmentId, id: threadId, projectId } = thread;
      const host = hosts.get(environmentId);
      const project = projects.get(scopedProjectKey(environmentId, projectId));
      const config = configs.get(environmentId);
      if (
        !host ||
        !project ||
        !config ||
        thread.deletedAt !== null ||
        threadHandoffClosesComposer(thread.handoff) ||
        thread.handoff?.state === "pending" ||
        thread.blockedOnThreadWait ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.source.pendingRuntimeRequest ||
        thread.pendingSubagentRequest ||
        thread.goal?.status === "blocked" ||
        isModelSelectionUnavailable(config, thread.modelSelection, projectId)
      ) {
        return [];
      }
      const key = scopedThreadKey(environmentId, threadId);
      const { detailRef } = selectThreadCreationDetail({
        threadRef: { environmentId, threadId },
        threadKey: key,
        queuedMessagesByThreadKey,
        outcomes,
      });
      if (!detailRef) return [];
      return [
        {
          key,
          ref: detailRef,
          title: thread.title.trim(),
          project,
          host,
          recent: threadRecentUse(threadOpens.recency(thread)),
        },
      ];
    })
    .sort((left, right) => right.recent - left.recent)
    .slice(0, 12);
}

export function ScrawlDestination(props: {
  readonly environmentId: EnvironmentId | null;
  readonly onChoose: (thread: ScopedThreadRef) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const rows = useRecentDestinations(props.environmentId);
  const bounds = useScrawlScreenInsets();
  return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={props.onCancel}
      className="absolute inset-0 items-center justify-center bg-backdrop"
      style={{
        paddingTop: bounds.top + 12,
        paddingBottom: bounds.bottom + 12,
        paddingLeft: bounds.left + 12,
        paddingRight: bounds.right + 12,
      }}
    >
      <Pressable accessible={false} className="absolute inset-0" onPress={props.onCancel} />
      <View
        className="w-full shrink overflow-hidden rounded-3xl border border-border bg-sheet"
        style={{ maxWidth: 440, height: Math.min(512, 128 + Math.max(1, rows.length) * 68) }}
      >
        <NativeScrollView contentInsetAdjustmentBehavior="never">
          <AppText accessibilityRole="header" className="px-5 py-4 text-lg font-t3-medium">
            {gt`Choose a thread for your markup`}
          </AppText>
          {rows.length === 0 ? (
            <AppText className="px-5 text-sm text-foreground-muted">
              {gt`No recent threads are available. Open a writable thread and try again.`}
            </AppText>
          ) : (
            rows.map((row) => {
              const duplicates = rows.filter(
                (other) =>
                  row.key !== other.key &&
                  row.title === other.title &&
                  row.project === other.project &&
                  row.host === other.host,
              );
              const detail = [row.project, row.host];
              if (duplicates.some((other) => other.ref.environmentId !== row.ref.environmentId)) {
                detail.push(row.ref.environmentId.slice(-8));
              }
              if (duplicates.some((other) => other.ref.environmentId === row.ref.environmentId)) {
                detail.push(row.ref.threadId.slice(-8));
              }
              return (
                <RowPressable
                  key={row.key}
                  accessibilityRole="button"
                  className="min-h-16 justify-center gap-1 border-t border-border px-5 py-2 active:bg-row-hover"
                  onPress={() => props.onChoose(row.ref)}
                >
                  <AppText className="text-base font-t3-medium" numberOfLines={2}>
                    {row.title || gt`Untitled thread`}
                  </AppText>
                  <AppText className="text-sm text-foreground-muted" numberOfLines={2}>
                    {detail.map((label) => `\u2068${label}\u2069`).join(" · ")}
                  </AppText>
                </RowPressable>
              );
            })
          )}
        </NativeScrollView>
        <View className="border-t border-border p-1">
          <Button
            fullWidth
            tone="text"
            label={gt`Cancel`}
            accessibilityLabel={gt`Cancel Markup`}
            onPress={props.onCancel}
          />
        </View>
      </View>
    </View>
  );
}
