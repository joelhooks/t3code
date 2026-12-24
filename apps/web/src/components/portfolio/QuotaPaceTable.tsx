import {
  classifyQuotaPace,
  formatAwakeCountdown,
  type QuotaPace,
} from "@t3tools/client-runtime/cartridges";
import type { PortfolioQuotaProvider } from "@t3tools/contracts/portfolio";
import { part, plural, T, useGT } from "gt-react";
import type { CSSProperties } from "react";

import { Badge } from "~/components/ui/badge";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { BurnSparkline } from "./Sparklines";
import { PORTFOLIO_CELL, PORTFOLIO_HEAD, PORTFOLIO_TABLE } from "./tableStyles";

const PACE_TEXT: Record<QuotaPace, string> = {
  safe: "text-success-foreground",
  tight: "text-warning-foreground",
  burning: "text-error-foreground",
};

const PACE_BADGE = { safe: "success", tight: "warning", burning: "error" } as const;

export function QuotaPaceTable(props: {
  readonly providers: ReadonlyArray<PortfolioQuotaProvider>;
}) {
  return (
    <div className="overflow-x-auto">
      <table className={PORTFOLIO_TABLE}>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Provider</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T context="quota remaining">Left</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Resets in</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T context="speed of quota use">Pace</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>6h burn</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Empty in / before reset</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {props.providers.map((provider) => (
            <QuotaRow key={provider.id} provider={provider} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function QuotaRow({ provider }: { readonly provider: PortfolioQuotaProvider }) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  const pace = classifyQuotaPace(provider);
  const resetsIn = provider.resetsInLabel ?? formatAwakeCountdown(provider.resetsAt, nowMs);
  const seats = provider.seatsCount ?? null;
  return (
    <tr className="border-b border-border last:border-b-0">
      <th scope="row" className={cn(PORTFOLIO_CELL, "min-w-36 text-left font-normal")}>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium text-foreground">{provider.label}</span>
          {provider.bonusNote ? (
            <Badge variant="label" style={{ "--label": "var(--ring)" } as CSSProperties}>
              {provider.bonusNote}
            </Badge>
          ) : null}
        </span>
        {seats !== null ? (
          <span className="text-xs text-muted-foreground">
            {gt`${plural(
              { count: seats },
              { one: part`${{ count: seats }} seat`, other: part`${{ count: seats }} seats` },
            )}`}
          </span>
        ) : null}
      </th>
      <td className={cn(PORTFOLIO_CELL, "text-foreground")}>{Math.round(provider.percentLeft)}%</td>
      <td className={cn(PORTFOLIO_CELL, "whitespace-nowrap text-muted-foreground")}>
        {resetsIn ?? "–"}
      </td>
      <td className={cn(PORTFOLIO_CELL, "whitespace-nowrap")}>
        {provider.paceMultiplier == null ? (
          <span className="text-muted-foreground">–</span>
        ) : (
          <>
            <span className={cn("font-semibold", PACE_TEXT[pace])}>
              {provider.paceMultiplier.toFixed(1)}x
            </span>{" "}
            <span className="text-xs text-muted-foreground">
              <T context="multiple of the quota budget, as in 2.1x budget">budget</T>
            </span>
          </>
        )}
      </td>
      <td className={PORTFOLIO_CELL}>
        <BurnSparkline samples={provider.burn6h} pace={pace} />
      </td>
      <td className={PORTFOLIO_CELL}>
        <Badge variant={PACE_BADGE[pace]}>
          {provider.emptyInLabel ??
            (provider.percentLeft <= 0
              ? gt`Empty`
              : provider.clearsReset
                ? gt`Lasts to reset`
                : gt`Runs out early`)}
        </Badge>
      </td>
    </tr>
  );
}
