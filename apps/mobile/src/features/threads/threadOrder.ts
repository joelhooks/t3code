import * as ThreadOrder from "@t3tools/client-runtime/state/thread-order";
import type { EnvironmentId } from "@t3tools/contracts";
import { mSource } from "gt-react-native";

export {
  applyPendingThreadOrder,
  computeThreadMoveAvailability,
  createPendingThreadOrder,
  createThreadMovePlanner,
  reconcilePendingThreadOrder,
  threadDropLifecycle,
  threadOrderAfterMove,
  type OrderRow,
  type PendingThreadOrder,
  type ThreadDragSection,
  type ThreadMoveAvailability,
  type ThreadMoveDestination,
} from "@t3tools/client-runtime/state/thread-order";

export function threadDragAction(
  source: ThreadOrder.ThreadDragSection,
  destination: ThreadOrder.ThreadDragSection,
  resolve = mSource,
) {
  return ThreadOrder.threadDragAction(source, destination, resolve);
}

export function threadDragDisabled(
  environmentId: EnvironmentId,
  input: {
    dropBusy: boolean;
    pendingOrder: ThreadOrder.PendingThreadOrder | null;
    holdingRows: ReadonlySet<EnvironmentId>;
    listEnvironments: {
      pinReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
      activeReorderEnvironmentIds: ReadonlySet<EnvironmentId>;
    };
  },
) {
  return (
    input.dropBusy ||
    input.pendingOrder !== null ||
    input.holdingRows.has(environmentId) ||
    (!input.listEnvironments.pinReorderEnvironmentIds.has(environmentId) &&
      !input.listEnvironments.activeReorderEnvironmentIds.has(environmentId))
  );
}

export function findThreadDragSource<
  Row extends { key: string; section: ThreadOrder.ThreadDragSection },
>(rows: readonly Row[], key: string, section: ThreadOrder.ThreadDragSection) {
  return rows.find((row) => row.key === key && row.section === section);
}

export function threadDropDestination(input: {
  source: ThreadOrder.ThreadDragSection;
  key: string;
  candidate: Required<Exclude<ThreadOrder.ThreadMoveDestination, string>>;
  activeAutoSorted: boolean;
  configLoaded: boolean;
  planners: Record<"active" | "pinned", ReturnType<typeof ThreadOrder.createThreadMovePlanner>>;
}) {
  const { section } = input.candidate;
  if (section === "settled" || (section === "active" && input.activeAutoSorted)) {
    return input.source !== section && input.configLoaded
      ? { section, targetId: null, placement: "before" as const }
      : null;
  }
  return input.planners[section](input.key, input.candidate) === null ? null : input.candidate;
}
