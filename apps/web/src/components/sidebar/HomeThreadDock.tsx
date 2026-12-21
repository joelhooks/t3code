import { homeThreadChildren } from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ReactNode } from "react";

export function HomeThreadDock(props: {
  readonly parents: readonly EnvironmentThreadShell[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly renderRow: (thread: EnvironmentThreadShell) => ReactNode;
}) {
  return props.parents.map((parent) => (
    <li
      key={`${parent.environmentId}:${parent.id}`}
      data-home-thread=""
      className="mb-1 border-b border-sidebar-border pb-1"
    >
      <ul role="presentation">{props.renderRow(parent)}</ul>
      <ul role="presentation" className="pl-4">
        {homeThreadChildren(parent, props.threads).map(props.renderRow)}
      </ul>
    </li>
  ));
}
