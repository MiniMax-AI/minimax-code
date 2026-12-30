import { DE_RUNTIME_TRANSLATIONS } from './de.js';
import {
  EN_RUNTIME_TRANSLATIONS,
  type RuntimeTranslationKey,
  type RuntimeTranslations,
} from './en.js';
import { ES_RUNTIME_TRANSLATIONS } from './es.js';
import { PT_BR_RUNTIME_TRANSLATIONS } from './pt-BR.js';
import { RU_RUNTIME_TRANSLATIONS } from './ru.js';
import { ZH_HANS_RUNTIME_TRANSLATIONS } from './zh-Hans.js';

type RuntimeLocale = 'en' | 'zh-Hans' | 'ru' | 'de' | 'es' | 'pt-BR';

const DEFAULT_RUNTIME_LOCALE: RuntimeLocale = 'en';

const RUNTIME_TRANSLATIONS: Readonly<Record<RuntimeLocale, RuntimeTranslations>> = {
  en: EN_RUNTIME_TRANSLATIONS,
  'zh-Hans': ZH_HANS_RUNTIME_TRANSLATIONS,
  ru: RU_RUNTIME_TRANSLATIONS,
  de: DE_RUNTIME_TRANSLATIONS,
  es: ES_RUNTIME_TRANSLATIONS,
  'pt-BR': PT_BR_RUNTIME_TRANSLATIONS,
};

/** Extract the canonical language subtag from a BCP 47 locale. */
export function getRuntimeLocaleLanguage(locale?: string | null): string {
  const candidate = locale?.trim().replace(/_/gu, '-');
  if (!candidate) return DEFAULT_RUNTIME_LOCALE;

  try {
    return new Intl.Locale(candidate).language.toLowerCase();
  } catch {
    return candidate.split('-')[0]?.toLowerCase() || DEFAULT_RUNTIME_LOCALE;
  }
}

/** Leave unsupported locales unset so callers can apply their own fallback order. */
export function resolveSupportedRuntimeLocale(locale?: string | null): RuntimeLocale | undefined {
  if (!locale?.trim()) return undefined;
  const language = getRuntimeLocaleLanguage(locale);
  switch (language) {
    case 'zh':
      return 'zh-Hans';
    case 'pt':
      return 'pt-BR';
    case 'en':
    case 'ru':
    case 'de':
    case 'es':
      return language;
    default:
      return undefined;
  }
}

/**
 * Resolve the effective runtime locale in Electron / CLI / headless processes:
 * prefers a supported `MAVIS_ELECTRON_LOCALE` (`en` / `zh` / `ru` / `de` / `es` / `pt-*`),
 * then falls back to `Intl`, POSIX `LANG`, and `'en'`.
 */
export function resolveRuntimeProcessLocale(
  env: Readonly<Record<string, string | undefined>> | undefined = (
    globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }
  ).process?.env,
): string {
  const electronLocale = env?.MAVIS_ELECTRON_LOCALE?.trim();
  if (electronLocale && resolveSupportedRuntimeLocale(electronLocale)) {
    return electronLocale.replace(/_/gu, '-');
  }
  const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
  if (intlLocale) return intlLocale;
  const lang = env?.LANG?.split('.')[0]?.replace(/_/gu, '-');
  return lang || DEFAULT_RUNTIME_LOCALE;
}

export function translateRuntimeText(
  locale: string | null | undefined,
  key: RuntimeTranslationKey,
): string {
  return RUNTIME_TRANSLATIONS[resolveSupportedRuntimeLocale(locale) ?? DEFAULT_RUNTIME_LOCALE][key];
}

export type { RuntimeTranslationKey } from './en.js';
