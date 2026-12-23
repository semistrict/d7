import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getNativeLocales, GTProvider, initializeGT, useLocale } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

const CATALOGS: Readonly<Record<string, () => Promise<{ default: unknown }>>> = {
  es: () => import("./translations/es.json"),
  zh: () => import("./translations/zh.json"),
  "pt-BR": () => import("./translations/pt-BR.json"),
  fr: () => import("./translations/fr.json"),
  de: () => import("./translations/de.json"),
  ja: () => import("./translations/ja.json"),
  ko: () => import("./translations/ko.json"),
  pl: () => import("./translations/pl.json"),
  ru: () => import("./translations/ru.json"),
  sv: () => import("./translations/sv.json"),
};

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) => {
    const loader = CATALOGS[locale];
    if (!loader) return {};
    const mod = await loader();
    return (mod.default ?? mod) as Record<string, unknown>;
  },
});

export function useLanguagePreference(): string {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.language ?? DEFAULT_LOCALE)
    : DEFAULT_LOCALE;
}

export function I18nProvider(props: { readonly children: ReactNode }) {
  const { catalogLocale, formattingLocale } = resolveLocaleSelection(
    useLanguagePreference(),
    getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  return (
    <GTProvider locale={catalogLocale} fallback={<View className="flex-1 bg-screen" />}>
      <DisplayedLocale catalogLocale={catalogLocale} formattingLocale={formattingLocale}>
        {props.children}
      </DisplayedLocale>
    </GTProvider>
  );
}

function DisplayedLocale(props: {
  readonly catalogLocale: string;
  readonly formattingLocale: string;
  readonly children: ReactNode;
}) {
  const displayedLocale = useLocale();
  const [formattingLocale, setFormattingLocale] = useState(props.formattingLocale);
  if (displayedLocale === props.catalogLocale && formattingLocale !== props.formattingLocale) {
    setFormattingLocale(props.formattingLocale);
  }
  return (
    <FormattingLocaleContext value={formattingLocale}>{props.children}</FormattingLocaleContext>
  );
}
