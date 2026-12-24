import type { NavigationState, PartialState } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

function firstString(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim().length > 0 ? first.trim() : null;
}

/**
 * Intercepts `/inbox/:environmentId` and `/inbox/:environmentId/:itemId` links routed through
 * `Home`'s linking alias, forwards the target to `onTarget`, and strips those transient params
 * from `Home`.
 */
export function takeInboxDeepLink(
  state: PartialState<NavigationState> | undefined,
  onTarget: (input: {
    readonly environmentId: EnvironmentId;
    readonly itemId: string | null;
  }) => void,
): PartialState<NavigationState> | undefined {
  if (!state) return state;
  const index = state.routes.findIndex((route) => route.name === "Home");
  const route = state.routes[index];
  const params = route?.params as Readonly<Record<string, unknown>> | undefined;
  if (!route || !params) return state;

  const environmentId = firstString(params.environmentId);
  const itemId = firstString(params.itemId);
  if (environmentId === null && itemId === null) return state;

  if (environmentId !== null) {
    onTarget({
      environmentId: EnvironmentId.make(environmentId),
      itemId,
    });
  }

  const { environmentId: _environmentId, itemId: _itemId, ...rest } = params;
  const routes = state.routes.slice();
  routes[index] = Object.keys(rest).length > 0 ? { ...route, params: rest } : { name: route.name };
  return { ...state, routes };
}
