import {
  PROGRAM_CHANGES,
  readProgramTally,
  type ProgramChange,
  type ProgramTally,
} from "@t3tools/shared/programTally";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

/** Each fits after a colon: "Ran a T3 program: renamed 1 thread". */
function deed(kind: ProgramChange | "read", count: number) {
  switch (kind) {
    case "unarchive":
      return msg`${plural({ count }, { one: part`unarchived ${{ count }} thread`, other: part`unarchived ${{ count }} threads` })}`;
    case "unsettle":
      return msg`${plural({ count }, { one: part`unsettled ${{ count }} thread`, other: part`unsettled ${{ count }} threads` })}`;
    case "rename":
      return msg`${plural({ count }, { one: part`renamed ${{ count }} thread`, other: part`renamed ${{ count }} threads` })}`;
    case "group":
      return msg`${plural({ count }, { one: part`grouped ${{ count }} thread`, other: part`grouped ${{ count }} threads` })}`;
    case "ungroup":
      return msg`${plural({ count }, { one: part`ungrouped ${{ count }} thread`, other: part`ungrouped ${{ count }} threads` })}`;
    case "linkIssue":
      return msg`${plural({ count }, { one: part`linked ${{ count }} issue`, other: part`linked ${{ count }} issues` })}`;
    case "unlinkIssue":
      return msg`${plural({ count }, { one: part`unlinked ${{ count }} issue`, other: part`unlinked ${{ count }} issues` })}`;
    case "linkPullRequest":
      return msg`${plural({ count }, { one: part`linked ${{ count }} pull request`, other: part`linked ${{ count }} pull requests` })}`;
    case "pin":
      return msg`${plural({ count }, { one: part`pinned ${{ count }} thread`, other: part`pinned ${{ count }} threads` })}`;
    case "unpin":
      return msg`${plural({ count }, { one: part`unpinned ${{ count }} thread`, other: part`unpinned ${{ count }} threads` })}`;
    case "snooze":
      return msg`${plural({ count }, { one: part`snoozed ${{ count }} thread`, other: part`snoozed ${{ count }} threads` })}`;
    case "unsnooze":
      return msg`${plural({ count }, { one: part`unsnoozed ${{ count }} thread`, other: part`unsnoozed ${{ count }} threads` })}`;
    case "markUnread":
      return msg`${plural({ count }, { one: part`marked ${{ count }} thread unread`, other: part`marked ${{ count }} threads unread` })}`;
    case "read":
      return msg`${plural({ count }, { one: part`read ${{ count }} thread`, other: part`read ${{ count }} threads` })}`;
  }
}

/**
 * Names the most important kind of change and counts the rest. Rows cut their end off, so the
 * threads that were only read come last, and only where nothing else needs the room.
 */
function programDeeds(tally: ProgramTally, resolve: M): string | undefined {
  const [first, ...others] = PROGRAM_CHANGES.filter((change) => (tally[change] ?? 0) > 0);
  const read = tally.read ?? 0;
  if (first === undefined) return read === 0 ? undefined : resolve(deed("read", read));
  const named = resolve(deed(first, tally[first] ?? 0));
  const count = others.reduce((sum, change) => sum + (tally[change] ?? 0), 0);
  if (count > 0)
    return resolve(
      msg`${plural({ count }, { one: part`${{ named }}, ${{ count }} more`, other: part`${{ named }}, ${{ count }} more` })}`,
    );
  return read === 0
    ? named
    : resolve(msg`${{ first: named }}, ${{ second: resolve(deed("read", read)) }}`);
}

/** What finished programs did. Nothing when no tally says so, as from an older server. */
export function programSummary(
  calls: ReadonlyArray<{ readonly output: unknown; readonly failed: boolean }>,
  resolve: M = mSource,
): string | undefined {
  const failed = calls.filter((call) => call.failed).length;
  const ran = calls.length - failed;
  const total: { -readonly [Key in keyof ProgramTally]: ProgramTally[Key] } = {};
  for (const { output } of calls) {
    const tally = readProgramTally(output);
    for (const change of PROGRAM_CHANGES) {
      const count = tally?.[change];
      if (count !== undefined) total[change] = (total[change] ?? 0) + count;
    }
    // Several programs may read the same threads, and a failed one's reads do not matter.
    if (calls.length === 1 && failed === 0 && tally?.read !== undefined) total.read = tally.read;
  }
  const deeds = programDeeds(total, resolve);
  if (deeds === undefined) return undefined;
  if (ran === 0)
    return resolve(
      msg`${plural({ count: failed }, { one: part`T3 program failed, but ${{ deeds }}`, other: part`${{ count: failed }} T3 programs failed, but ${{ deeds }}` })}`,
    );
  return failed === 0
    ? resolve(
        msg`${plural({ count: ran }, { one: part`Ran a T3 program: ${{ deeds }}`, other: part`Ran ${{ count: ran }} T3 programs: ${{ deeds }}` })}`,
      )
    : resolve(
        msg`${plural({ count: ran }, { one: part`Ran ${{ count: ran }} T3 program, ${{ failed }} failed: ${{ deeds }}`, other: part`Ran ${{ count: ran }} T3 programs, ${{ failed }} failed: ${{ deeds }}` })}`,
      );
}
