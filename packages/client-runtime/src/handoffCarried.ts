import type { OrchestrationV2HandoffCarried } from "@t3tools/contracts/orchestrationV2";
import { msg, part, plural, type Msg } from "gt-i18n";

/**
 * What the new model got at a switch and what it has to look up, or null when the server did not
 * say. Counts only the rest: how many messages came along means nothing to the reader.
 */
export function handoffCarriedLabel(
  carried: OrchestrationV2HandoffCarried | null | undefined,
  locale?: string,
): string | Msg | null {
  if (carried?.since === undefined) return null;
  const since = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(
    Date.parse(carried.since),
  );
  const { requests, requestsOmitted, othersOmitted, fromAgent } = carried;
  const count = requestsOmitted + othersOmitted;
  if (count === 0) return msg`Carried over: everything since ${{ since }}.`;
  const shown = new Intl.NumberFormat(locale).format(count);
  if (requests === 0 || requestsOmitted > 0)
    return msg`Carried over: the newest messages since ${{ since }}. Can be looked up: ${plural(
      { count },
      { one: part`${{ shown }} older one`, other: part`${{ shown }} older ones` },
    )}.`;
  return fromAgent
    ? msg`Carried over: all instructions since ${{ since }}. Can be looked up: ${plural(
        { count },
        {
          one: part`${{ shown }} reply or command`,
          other: part`${{ shown }} replies and commands`,
        },
      )}.`
    : msg`Carried over: all your messages and decisions since ${{ since }}. Can be looked up: ${plural(
        { count },
        {
          one: part`${{ shown }} reply or command`,
          other: part`${{ shown }} replies and commands`,
        },
      )}.`;
}
