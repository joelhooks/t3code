import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, Var } from "gt-react";

import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { ActiveProjectsTable } from "./ActiveProjectsTable";
import { QuotaPaceTable } from "./QuotaPaceTable";
import { usePortfolio } from "./usePortfolio";

/** Renders nothing for an environment without a portfolio, so Usage stays as it was. */
export function PortfolioSection(props: {
  readonly environmentId: EnvironmentId;
  /** Set when several environments are shown, to say whose numbers these are. */
  readonly environmentLabel: string | null;
}) {
  const snapshot = usePortfolio(props.environmentId);
  if (snapshot === null) return null;
  const { providers, workstreams: projects, observedAt, stale, headline } = snapshot;
  return (
    <div data-portfolio className="flex flex-col gap-6 border-b border-border pb-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {props.environmentLabel ? (
          <span className="font-medium text-foreground">{props.environmentLabel}</span>
        ) : null}
        {headline ? <span className="text-foreground">{headline}</span> : null}
        {observedAt ? (
          <span>
            <T>
              Updated{" "}
              <Var>
                <RelativeTime timestamp={observedAt} />
              </Var>
            </T>
          </span>
        ) : null}
        {stale ? (
          <Badge variant="warning">
            <T>Out of date</T>
          </Badge>
        ) : null}
      </div>
      {providers.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-foreground">
            <T>Quota & Pace</T>
          </h2>
          <QuotaPaceTable providers={providers} />
        </section>
      ) : null}
      {projects.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-foreground">
            <T>Active Projects</T>
          </h2>
          <ActiveProjectsTable environmentId={props.environmentId} projects={projects} />
        </section>
      ) : null}
    </div>
  );
}
