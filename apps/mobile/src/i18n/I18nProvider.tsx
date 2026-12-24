import { recordSplashBackstop } from "@t3tools/client-runtime/cartridges";
import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getNativeLocales, GTProvider, setLocale } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { activateLocaleSelection } from "./I18nProvider.logic";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

export function useLanguagePreference(): string {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.language ?? DEFAULT_LOCALE)
    : DEFAULT_LOCALE;
}

/** Translates the app into the saved language; "system" follows the device. Mounted once in App. */
export function I18nProvider(props: { readonly children: ReactNode }) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const waiting = AsyncResult.isInitial(preferences);
  const language = AsyncResult.isSuccess(preferences) ? preferences.value.language : undefined;
  const { catalogLocale, formattingLocale } = resolveLocaleSelection(
    language ?? DEFAULT_LOCALE,
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  const [displayedFormat, setDisplayedFormat] = useState<string>();
  const started = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- GT's native store can start with a different language from the saved T3 preference.
  useEffect(() => {
    if (waiting) return;
    const controller = new AbortController();
    async function activate() {
      const result = await activateLocaleSelection({
        catalogLocale,
        formattingLocale,
        defaultLocale: DEFAULT_LOCALE,
        alreadyStarted: started.current,
        signal: controller.signal,
        setLocale,
        onWarn: (message, locale, error) => console.warn(message, locale, error),
        onBackstop: recordSplashBackstop,
      });
      if (result.status !== "ready") return;
      started.current = true;
      setDisplayedFormat(result.formattingLocale);
    }
    void activate();
    return () => {
      controller.abort();
    };
  }, [waiting, catalogLocale, formattingLocale]);

  if (displayedFormat === undefined) return <View className="flex-1 bg-screen" />;
  return (
    <GTProvider fallback={<View className="flex-1 bg-screen" />}>
      <FormattingLocaleContext value={displayedFormat}>{props.children}</FormattingLocaleContext>
    </GTProvider>
  );
}
