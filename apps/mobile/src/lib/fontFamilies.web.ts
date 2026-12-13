export type MobileFontId = "system" | "dm-sans";
export type MobileMonoFontId = "system" | "meslo";

export interface MobileFontFamilies {
  readonly regular: string;
  readonly medium: string;
  readonly semibold: string;
  readonly bold: string;
}

const WEB_SANS_STACK =
  '"DMSans-Web", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const WEB_MONO_STACK =
  '"DockyardMono-Web", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export const MOBILE_FONT_FAMILIES: Readonly<Record<MobileFontId, MobileFontFamilies>> = {
  system: {
    regular: WEB_SANS_STACK,
    medium: WEB_SANS_STACK,
    semibold: WEB_SANS_STACK,
    bold: WEB_SANS_STACK,
  },
  "dm-sans": {
    regular: WEB_SANS_STACK,
    medium: WEB_SANS_STACK,
    semibold: WEB_SANS_STACK,
    bold: WEB_SANS_STACK,
  },
};

export const MOBILE_MONO_FONT_FAMILIES: Readonly<Record<MobileMonoFontId, string>> = {
  system: WEB_MONO_STACK,
  meslo: WEB_MONO_STACK,
};

export const DEFAULT_MOBILE_FONT_ID: MobileFontId = "dm-sans";
export const DEFAULT_MOBILE_MONO_FONT_ID: MobileMonoFontId = "system";

export function resolveMobileFontId(value: unknown): MobileFontId {
  return value === "system" || value === "dm-sans" ? value : DEFAULT_MOBILE_FONT_ID;
}

export function resolveMobileMonoFontId(value: unknown): MobileMonoFontId {
  return value === "system" || value === "meslo" ? value : DEFAULT_MOBILE_MONO_FONT_ID;
}

export function resolveFontFamilyVariables(
  fontId: MobileFontId,
  monoFontId: MobileMonoFontId,
): Record<string, string> {
  const families = MOBILE_FONT_FAMILIES[fontId];
  return {
    "--font-sans": families.regular,
    "--font-medium": families.medium,
    "--t3-font-semibold": families.semibold,
    "--font-bold": families.bold,
    "--font-mono": MOBILE_MONO_FONT_FAMILIES[monoFontId],
  };
}
