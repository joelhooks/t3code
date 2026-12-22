import { HeaderHeightContext } from "@react-navigation/elements";
import { use, type ReactNode } from "react";

import { NativeColumnLayoutMetricsContext } from "../../native/native-layout-metrics";

/**
 * The feed insets its content past the bar it scrolls under. Home's tabs already push it below
 * that bar, so it is told there is none. Always the same elements, so the feed is not remounted
 * when the tabs appear.
 */
export function FeedBelowTabs(props: { readonly active: boolean; readonly children: ReactNode }) {
  const headerHeight = use(HeaderHeightContext);
  const metrics = use(NativeColumnLayoutMetricsContext);
  return (
    <HeaderHeightContext value={props.active ? 0 : headerHeight}>
      <NativeColumnLayoutMetricsContext
        value={
          props.active && metrics
            ? { ...metrics, safeArea: { ...metrics.safeArea, top: 0 } }
            : metrics
        }
      >
        {props.children}
      </NativeColumnLayoutMetricsContext>
    </HeaderHeightContext>
  );
}
