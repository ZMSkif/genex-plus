/**
 * The plugin's own words in the app's language, for what the backend puts in front of the person (the
 * native confirmation): looked up by their English in the same `locales/<lang>.json` the page uses. A word
 * with no translation stays English.
 */
import { readFileSync } from "node:fs";
import { currentLocale, formatMessage, type MessageParams } from "../../shared/i18n.ts";
import type { Locale } from "../../shared/locale.ts";

const catalogs = new Map<Locale, Readonly<Record<string, unknown>>>();

function catalog(locale: Locale): Readonly<Record<string, unknown>> {
  const known = catalogs.get(locale);
  if (known) return known;
  let read: Readonly<Record<string, unknown>> = {};
  try {
    read = JSON.parse(readFileSync(new URL(`./locales/${locale}.json`, import.meta.url), "utf8"));
  } catch {
    // English has no catalog, and a missing one leaves the English.
  }
  catalogs.set(locale, read);
  return read;
}

/** The English text in the app's language, its placeholders filled. */
export function say(english: string, params?: MessageParams): string {
  const locale = currentLocale();
  const translated = catalog(locale)[english];
  return formatMessage(typeof translated === "string" && translated ? translated : english, params, locale);
}
