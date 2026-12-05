export const supportedLocales = Object.freeze(["en", "ru"] as const);
export type Locale = (typeof supportedLocales)[number];
export const fallbackLocale: Locale = "en";

export { formatDiagnostic } from "./diagnostics.js";
