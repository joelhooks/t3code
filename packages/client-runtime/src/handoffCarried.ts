import type { OrchestrationV2HandoffCarried } from "@t3tools/contracts/orchestrationV2";
import { msg, part, plural, type Msg } from "gt-i18n";

/**
 * What the new model got at a switch and what it did not, or null when the server did not say.
 * Counts only what was left out: how many messages came along means nothing to the reader.
 */
export function handoffCarriedLabel(
  carried: OrchestrationV2HandoffCarried | null | undefined,
  locale?: string,
): string | Msg | null {
  if (carried?.since === undefined) return null;
  const since = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(
    Date.parse(carried.since),
  );
  const { requests, requestsOmitted: older, othersOmitted: count, fromAgent } = carried;
  if (older > 0)
    return msg`Carried over: the newest messages and decisions. ${plural(
      { older },
      { one: part`${{ older }} older one`, other: part`${{ older }} older ones` },
    )} and ${plural(
      { count },
      { one: part`${{ count }} reply or command`, other: part`${{ count }} replies and commands` },
    )} left out.`;
  if (count === 0) return msg`Carried over: everything since ${{ since }}.`;
  if (requests === 0)
    return msg`Carried over: the newest replies since ${{ since }}. ${plural(
      { count },
      {
        one: part`${{ count }} older reply or command`,
        other: part`${{ count }} older replies and commands`,
      },
    )} left out.`;
  return fromAgent
    ? msg`Carried over: all instructions since ${{ since }}. ${plural(
        { count },
        {
          one: part`${{ count }} reply or command`,
          other: part`${{ count }} replies and commands`,
        },
      )} left out.`
    : msg`Carried over: all your messages and decisions since ${{ since }}. ${plural(
        { count },
        {
          one: part`${{ count }} reply or command`,
          other: part`${{ count }} replies and commands`,
        },
      )} left out.`;
}
