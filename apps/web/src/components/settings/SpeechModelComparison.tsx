import { useFormattingLocale } from "../../i18n/I18nProvider";
import { compareLanguageLabels } from "./SpeechLanguageSelect";

export function useSpeechModelSizeFormatter() {
  const locale = useFormattingLocale();
  return (bytes: number) =>
    `${Math.round(bytes / 1024 / 1024).toLocaleString(locale, { useGrouping: false })} MB`;
}

const commonLanguages = [
  "en",
  "zh",
  "hi",
  "es",
  "fr",
  "bn",
  "pt",
  "id",
  "ur",
  "ru",
  "de",
  "ja",
  "mr",
  "vi",
  "te",
  "sw",
  "ha",
  "tr",
  "tl",
  "ta",
  "jw",
  "ko",
  "am",
  "th",
  "it",
  "gu",
  "kn",
  "yo",
];

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = "en",
) {
  const order = [...new Set([...preferred, ...commonLanguages])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return languages.toSorted(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}
