import { getLocale, msg } from "gt-i18n";

import type { CustomFrontendSource } from "../app/DesktopCustomFrontend.ts";
import { m } from "../i18n/messages.ts";
import { escapeHtml, renderHtml } from "../DesktopHtml.ts";
import styles from "./frontend.css?raw";
import cloudShellUnavailableTemplate from "./cloudShellUnavailable.html?raw";
import pickerTemplate from "./frontendPicker.html?raw";
import unavailableTemplate from "./frontendUnavailable.html?raw";

export const PICKER_ORIGIN = "https://frontend-picker.invalid";
export const GUIDE = "https://t3.codes/docs/custom-frontends";
export const TERMS = "https://t3.codes/terms-of-service#liability";

export function pickerHtml(source: string, error?: string) {
  return renderHtml(pickerTemplate, {
    locale: escapeHtml(getLocale()),
    origin: PICKER_ORIGIN,
    styles,
    source: escapeHtml(source),
    invalid: String(!!error),
    describedby: error ? 'aria-describedby="error"' : "",
    error: error ? `<p class="error" id="error" role="alert">${escapeHtml(error)}</p>` : "",
    terms: TERMS,
    guide: GUIDE,
    title: escapeHtml(m(msg("Custom frontend"))),
    description: escapeHtml(
      m(msg("D7 will load this frontend at startup. Switch back anytime from View.")),
    ),
    label: escapeHtml(m(msg("Development server URL or build folder"))),
    browse: escapeHtml(m(msg("Browse…"))),
    warning: escapeHtml(m(msg("Only use code you trust."))),
    permissions: escapeHtml(
      m(
        msg(
          "This frontend and future edits can access your connected environments and run commands with your permissions.",
        ),
      ),
    ),
    liability: escapeHtml(m(msg("Use at your own risk. D7’ liability is limited."))),
    termsLabel: escapeHtml(m(msg("Terms of Service"))),
    guideLabel: escapeHtml(m(msg("Custom frontend guide"))),
    cancel: escapeHtml(m(msg("Cancel"))),
    confirm: escapeHtml(m(msg("Trust and Use"))),
  });
}

/** Shown instead of a blank window, so a stopped dev server or missing build always has a way out. */
export function unavailableHtml(source: CustomFrontendSource) {
  const location = "targetOrigin" in source ? source.targetOrigin.origin : source.assetDirectory;
  const title = escapeHtml(m(msg("Custom frontend unavailable")));
  const detail =
    "targetOrigin" in source
      ? m(msg("Check the dev server, then try again."))
      : m(msg("Build the web app into this folder. The window reloads when index.html appears."));
  return renderHtml(unavailableTemplate, {
    locale: escapeHtml(getLocale()),
    styles,
    title,
    detail: escapeHtml(detail),
    location: escapeHtml(location),
    retry: escapeHtml(m(msg("Try again"))),
    restore: escapeHtml(m(msg("Use bundled frontend"))),
  });
}

/** Shown when Dockyard Cloud is unreachable in Thin Cloud Shell mode; zero-privilege retry link. */
export function cloudShellUnavailableHtml(input: {
  readonly cloudOrigin: string;
  readonly errorDescription?: string | undefined;
  readonly errorCode?: number | undefined;
}) {
  const retryUrl = `${input.cloudOrigin.replace(/\/+$/, "")}/`;
  const errorText =
    input.errorDescription && input.errorDescription.trim().length > 0
      ? input.errorCode !== undefined
        ? `${input.errorDescription.trim()} (${input.errorCode})`
        : input.errorDescription.trim()
      : "";
  const errorDetail =
    errorText.length > 0 ? `<p class="error-detail">${escapeHtml(errorText)}</p>` : "";
  return renderHtml(cloudShellUnavailableTemplate, {
    locale: escapeHtml(getLocale()),
    styles,
    title: escapeHtml("Dockyard Cloud unavailable"),
    detail: escapeHtml("Could not reach Dockyard Cloud. Check your connection and try again."),
    location: escapeHtml(input.cloudOrigin),
    errorDetail,
    retryUrl: escapeHtml(retryUrl),
    retry: escapeHtml("Try again"),
  });
}
