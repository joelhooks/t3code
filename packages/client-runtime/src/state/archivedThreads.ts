import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Arr from "effect/Array";
import * as Function from "effect/Function";
import * as Order from "effect/Order";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { threadKey } from "./entities.ts";
import { hiddenThreadKeys, type TagFilteredEnvironment } from "./threadTagFilter.ts";

export interface ArchivedSnapshotEntry {
  readonly environmentId: EnvironmentId;
  readonly snapshot: OrchestrationV2ArchivedShellSnapshot;
}

export interface ArchivedThreadSnapshotsState {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
}

const ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR = "\u001f";
const environmentIdOrder = Order.String as Order.Order<EnvironmentId>;

export function makeArchivedThreadsEnvironmentKey(
  environmentIds: ReadonlyArray<EnvironmentId>,
): string {
  return Function.pipe(environmentIds, Arr.sort(environmentIdOrder), (sortedEnvironmentIds) =>
    sortedEnvironmentIds.join(ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR),
  );
}

function parseArchivedThreadsEnvironmentKey(key: string): ReadonlyArray<EnvironmentId> {
  if (key.length === 0) {
    return [];
  }
  return Function.pipe(
    key.split(ARCHIVED_THREADS_ENVIRONMENT_KEY_SEPARATOR),
    Arr.map((environmentId) => EnvironmentId.make(environmentId)),
  );
}

export function createArchivedThreadSnapshotsAtomFamily<E>(options: {
  readonly getSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ArchivedShellSnapshot, E>>;
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** Live threads the tag filter hides, so archived children of hidden parents stay hidden. */
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  /** Live threads, so archived children of loaded, visible parents stay visible. */
  readonly liveThreadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  /** Whether any connected environment hides tags, including ones outside this archive's scope. */
  readonly anyEnvironmentHidingAtom: Atom.Atom<boolean>;
  readonly labelPrefix: string;
}) {
  return Atom.family((environmentKey: string) =>
    Atom.make((get): ArchivedThreadSnapshotsState => {
      const snapshots: ArchivedSnapshotEntry[] = [];
      const environments: TagFilteredEnvironment[] = [];
      let error: string | null = null;
      let isLoading = false;

      for (const environmentId of parseArchivedThreadsEnvironmentKey(environmentKey)) {
        const result = get(options.getSnapshotAtom(environmentId));
        isLoading ||= result.waiting;

        const snapshot = AsyncResult.getOrElse(result, () => null);
        if (snapshot !== null) {
          const hideGroups =
            !get(options.threadGroupsEnabledAtom(environmentId)) &&
            snapshot.threads.some((thread) => thread.group);
          snapshots.push({
            environmentId,
            snapshot: hideGroups
              ? {
                  ...snapshot,
                  threads: snapshot.threads.map((thread) =>
                    thread.group ? { ...thread, group: null } : thread,
                  ),
                }
              : snapshot,
          });
        }
        // A page that has not arrived still counts, so its tags apply to children elsewhere.
        environments.push({
          environmentId,
          threads: snapshot?.threads ?? [],
          hiddenTags: get(options.hiddenThreadTagsAtom(environmentId)),
        });

        if (error === null && result._tag === "Failure") {
          error = "Failed to load archived threads.";
        }
      }

      // One pass over every environment's page, so archived tasks follow parents archived elsewhere.
      // Any connected machine may hide an unloaded parent, so the global flag decides, not the scope.
      const hidingAnywhere = get(options.anyEnvironmentHidingAtom);
      const live = new Set(get(options.liveThreadRefsAtom).map(threadKey));
      const hidden = hiddenThreadKeys(
        environments,
        get(options.hiddenThreadKeysAtom),
        hidingAnywhere ? live : undefined,
        hidingAnywhere,
      );
      // Unarchiving is not a shell removal, so this page is not refetched when another client
      // unarchives a thread; the thread is live again and no longer belongs here.
      const shown = (environmentId: EnvironmentId, thread: { readonly id: ThreadId }) => {
        const key = threadKey({ environmentId, threadId: thread.id });
        return !hidden.has(key) && !live.has(key);
      };
      if (
        snapshots.every(({ environmentId, snapshot }) =>
          snapshot.threads.every((thread) => shown(environmentId, thread)),
        )
      ) {
        return { snapshots, error, isLoading };
      }
      return {
        snapshots: snapshots.map(({ environmentId, snapshot }) => ({
          environmentId,
          snapshot: {
            ...snapshot,
            threads: snapshot.threads.filter((thread) => shown(environmentId, thread)),
          },
        })),
        error,
        isLoading,
      };
    }).pipe(Atom.withLabel(`${options.labelPrefix}:${environmentKey}`)),
  );
}

/** Gather a named group across projects only after scope, tag and search filters have run. */
export function archivedThreadSections<
  Project extends { readonly title: string },
  Thread extends {
    readonly group?: ThreadGroup | null | undefined;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  },
>(
  projects: readonly {
    readonly key: string;
    readonly project: Project;
    readonly title?: string;
    readonly threads: readonly Thread[];
  }[],
  sortOrder?: "newest" | "oldest",
) {
  const sections = new Map<
    string,
    {
      key: string;
      title: string;
      project: Project;
      group: ThreadGroup | null;
      rows: { thread: Thread; project: Project }[];
    }
  >();
  for (const { key, project, title, threads } of projects) {
    for (const thread of threads) {
      const group = thread.group ?? null;
      const sectionKey = group ? `group:${group.id}` : `project:${key}`;
      let section = sections.get(sectionKey);
      if (!section) {
        section = {
          key: sectionKey,
          title: group?.name ?? title ?? project.title,
          project,
          group,
          rows: [],
        };
        sections.set(sectionKey, section);
      } else if (!section.group?.icon && group?.icon) {
        section.group = group;
      }
      section.rows.push({ thread, project });
    }
  }
  const result = Array.from(sections.values());
  const byDate = (a: Thread, b: Thread) =>
    (sortOrder === "oldest" ? 1 : -1) *
    (a.archivedAt ?? a.updatedAt).localeCompare(b.archivedAt ?? b.updatedAt);
  for (const section of result) {
    if (section.group) section.rows.sort((a, b) => byDate(a.thread, b.thread));
  }
  // Desktop keeps project order. Both mobile clients order sections by their first result.
  if (sortOrder) result.sort((a, b) => byDate(a.rows[0]!.thread, b.rows[0]!.thread));
  return result;
}
