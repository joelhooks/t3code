import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useAdaptiveWorkspaceLayout } from "../layout/adaptive-workspace-context";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  moveNavigationTab,
  navigationCustomizationAvailable,
  toggleNavigationTabVisibility,
  MOBILE_RAIL_PRIMARY_CAPACITY,
  isUnhideableNavigationTab,
} from "../layout/workspace/navigation-tab-order";
import { AppText as Text } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SymbolView } from "../../components/ui/AppSymbol";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  NAVIGATION_TAB_ICONS,
  useNavigationTabOrder,
  useEnabledNavigationTabs,
  resolveNavigationTabLabel,
  useHiddenNavigationTabs,
  useHomeTabLabel,
  useNavigationTabOptions,
} from "../layout/workspace/navigation-tabs";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { resolveWorkspaceTabOrder } from "../layout/workspace/workspace-tabs-state";
import { clearAgentUiPreferenceOverrides } from "../../state/agent-ui-preferences";

export function SettingsNavigationRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const tabOptions = useNavigationTabOptions();
  const homeLabel = useHomeTabLabel();
  const order = useNavigationTabOrder();
  const { layout } = useAdaptiveWorkspaceLayout();
  const capacity =
    Platform.OS === "android" && layout.usesSplitView ? 5 : MOBILE_RAIL_PRIMARY_CAPACITY;
  const enabled = useEnabledNavigationTabs();
  const hidden = useHiddenNavigationTabs();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const customizable = navigationCustomizationAvailable(order.length);
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const save = useAtomCommand(saveMobilePreferences);
  return (
    <SettingsScreen title={gt`Navigation tabs`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          {gt`Choose up to 3 tabs for the rail (Settings stays last, 4 items total). Other enabled tabs automatically appear in the More menu.`}
        </Text>
        <SettingsSection title={gt`Tab order`}>
          {order.map((tab, index) => {
            const label = resolveNavigationTabLabel(tab, homeLabel, m, "menu");
            const isHidden = hidden.includes(tab);
            const enabledIndex = enabled.indexOf(tab);
            const isUnhideable = isUnhideableNavigationTab(tab);
            const isLastEnabled = !isHidden && enabled.length <= 1;
            const placementLabel = isHidden
              ? gt({ context: "navigation tab visibility status" })`Hidden`
              : enabledIndex >= 0 && enabledIndex < capacity
                ? gt`Rail · Slot ${{ position: enabledIndex + 1 }}`
                : gt`In More menu`;
            return (
              <View key={tab} className="flex-row items-center gap-3 px-4 py-3">
                <SymbolView
                  name={NAVIGATION_TAB_ICONS[tab]}
                  size={22}
                  tintColorClassName={isHidden ? "accent-icon-muted" : "accent-icon"}
                />
                <View className="flex-1">
                  <Text className={isHidden ? "text-foreground-muted" : undefined}>{label}</Text>
                  <Text className="text-xs text-foreground-muted">{placementLabel}</Text>
                </View>
                <IconButton
                  icon={isHidden ? "eye.slash" : "eye"}
                  accessibilityLabel={
                    isHidden ? gt`Show ${{ tab: label }}` : gt`Hide ${{ tab: label }}`
                  }
                  disabled={!ready || isLastEnabled || isUnhideable}
                  onPress={() => {
                    clearAgentUiPreferenceOverrides(["hiddenNavigationTabs"]);
                    void save({
                      transform: (current) => ({
                        hiddenNavigationTabs: toggleNavigationTabVisibility(
                          current.hiddenNavigationTabs,
                          tab,
                          tabOptions,
                        ),
                      }),
                    });
                  }}
                />
                {customizable ? (
                  <>
                    <IconButton
                      icon="arrow.up"
                      accessibilityLabel={gt`Move ${{ tab: label }} up`}
                      disabled={!ready || index === 0}
                      onPress={() => {
                        clearAgentUiPreferenceOverrides(["navigationTabOrder"]);
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              resolveWorkspaceTabOrder(current.navigationTabOrder, tabOptions),
                              tab,
                              index - 1,
                              tabOptions,
                            ),
                          }),
                        });
                      }}
                    />
                    <IconButton
                      icon="arrow.down"
                      accessibilityLabel={gt`Move ${{ tab: label }} down`}
                      disabled={!ready || index === order.length - 1}
                      onPress={() => {
                        clearAgentUiPreferenceOverrides(["navigationTabOrder"]);
                        void save({
                          transform: (current) => ({
                            navigationTabOrder: moveNavigationTab(
                              resolveWorkspaceTabOrder(current.navigationTabOrder, tabOptions),
                              tab,
                              index + 1,
                              tabOptions,
                            ),
                          }),
                        });
                      }}
                    />
                  </>
                ) : null}
              </View>
            );
          })}
        </SettingsSection>
        <Button
          label={gt`Reset tabs`}
          tone="text"
          disabled={!ready}
          onPress={() => {
            clearAgentUiPreferenceOverrides(["navigationTabOrder", "hiddenNavigationTabs"]);
            void save({ navigationTabOrder: [], hiddenNavigationTabs: [] });
          }}
        />
      </ScreenScrollView>
    </SettingsScreen>
  );
}
