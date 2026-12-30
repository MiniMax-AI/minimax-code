export type LocaleRegion = 'overseas' | 'cn';

export enum LOCALE_MAP {
  EN = 'en',
  ZH_HANS = 'zh-Hans',
  RU = 'ru',
  DE = 'de',
  ES = 'es',
  PT_BR = 'pt-BR',
}

export type AppLocale = `${LOCALE_MAP}`;

export type DesktopStoredLanguage = 'en' | 'zh' | 'ru' | 'de' | 'es' | 'pt-BR';

export const DEFAULT_LOCALE: LOCALE_MAP = LOCALE_MAP.EN;

export const OVERSEAS_SUPPORTED_LOCALES = [
  LOCALE_MAP.EN,
  LOCALE_MAP.ZH_HANS,
  LOCALE_MAP.RU,
  LOCALE_MAP.DE,
  LOCALE_MAP.ES,
  LOCALE_MAP.PT_BR,
] as const;

export const CN_SUPPORTED_LOCALES = [LOCALE_MAP.EN, LOCALE_MAP.ZH_HANS] as const;

/** Overseas landing page footer locales (5 languages; Simplified Chinese lives on code.minimax.cn). */
export const OVERSEAS_LANDING_LOCALES = [
  LOCALE_MAP.EN,
  LOCALE_MAP.RU,
  LOCALE_MAP.DE,
  LOCALE_MAP.ES,
  LOCALE_MAP.PT_BR,
] as const;

export const MINORITY_LOCALES = [
  LOCALE_MAP.RU,
  LOCALE_MAP.DE,
  LOCALE_MAP.ES,
  LOCALE_MAP.PT_BR,
] as const;

export type MinorityLocale = (typeof MINORITY_LOCALES)[number];

export const LOCALE_NATIVE_LABELS: Readonly<Record<LOCALE_MAP, string>> = {
  [LOCALE_MAP.EN]: 'English',
  [LOCALE_MAP.ZH_HANS]: '简体中文',
  [LOCALE_MAP.RU]: 'Русский',
  [LOCALE_MAP.DE]: 'Deutsch',
  [LOCALE_MAP.ES]: 'Español',
  [LOCALE_MAP.PT_BR]: 'Português (Brasil)',
};

export const LOCALE_URL_SLUGS: Readonly<Record<MinorityLocale, string>> = {
  [LOCALE_MAP.RU]: 'ru',
  [LOCALE_MAP.DE]: 'de',
  [LOCALE_MAP.ES]: 'es',
  [LOCALE_MAP.PT_BR]: 'pt-br',
};

export const URL_SLUG_TO_LOCALE: Readonly<Record<string, LOCALE_MAP>> = {
  ru: LOCALE_MAP.RU,
  de: LOCALE_MAP.DE,
  es: LOCALE_MAP.ES,
  'pt-br': LOCALE_MAP.PT_BR,
};

export const LOCALE_OG_MAP: Readonly<Record<LOCALE_MAP, string>> = {
  [LOCALE_MAP.EN]: 'en_US',
  [LOCALE_MAP.ZH_HANS]: 'zh_CN',
  [LOCALE_MAP.RU]: 'ru_RU',
  [LOCALE_MAP.DE]: 'de_DE',
  [LOCALE_MAP.ES]: 'es_ES',
  [LOCALE_MAP.PT_BR]: 'pt_BR',
};

export const DAYJS_LOCALE_MAP: Readonly<Record<LOCALE_MAP, string>> = {
  [LOCALE_MAP.EN]: 'en',
  [LOCALE_MAP.ZH_HANS]: 'zh-cn',
  [LOCALE_MAP.RU]: 'ru',
  [LOCALE_MAP.DE]: 'de',
  [LOCALE_MAP.ES]: 'es',
  [LOCALE_MAP.PT_BR]: 'pt-br',
};

export function getSupportedLocales(region: LocaleRegion = 'overseas'): readonly LOCALE_MAP[] {
  return region === 'cn' ? CN_SUPPORTED_LOCALES : OVERSEAS_SUPPORTED_LOCALES;
}

export function isMinorityLocale(locale: unknown): locale is MinorityLocale {
  return (
    locale === LOCALE_MAP.RU ||
    locale === LOCALE_MAP.DE ||
    locale === LOCALE_MAP.ES ||
    locale === LOCALE_MAP.PT_BR
  );
}

/**
 * Normalize an arbitrary locale / language tag to a supported canonical AppLocale.
 * When `region === 'cn'`, only `en` and `zh-Hans` are accepted; minority locales return `null`.
 */
export function normalizeLocale(
  raw?: string | null,
  region: LocaleRegion = 'overseas',
): LOCALE_MAP | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized) return null;
  if (normalized === 'cn') return LOCALE_MAP.ZH_HANS;
  if (normalized === 'en' || normalized.startsWith('en-')) return LOCALE_MAP.EN;
  if (normalized === 'zh' || normalized.startsWith('zh-')) return LOCALE_MAP.ZH_HANS;
  if (region === 'overseas') {
    if (normalized === 'ru' || normalized.startsWith('ru-')) return LOCALE_MAP.RU;
    if (normalized === 'de' || normalized.startsWith('de-')) return LOCALE_MAP.DE;
    if (normalized === 'es' || normalized.startsWith('es-')) return LOCALE_MAP.ES;
    if (normalized === 'pt' || normalized.startsWith('pt-')) return LOCALE_MAP.PT_BR;
  }
  return null;
}

/**
 * Explicit binary projection for legacy / Admin operation configs that only maintain zh & en:
 * only `zh-Hans` maps to `'zh'`; every other locale (en, ru, de, es, pt-BR) maps to `'en'`.
 */
export function getBinaryContentLocale(locale?: string | null): 'zh' | 'en' {
  return normalizeLocale(locale, 'overseas') === LOCALE_MAP.ZH_HANS ? 'zh' : 'en';
}

/** Map canonical AppLocale to Electron electron-store `config.language` value (keeps 'zh' for backwards compat). */
export function toDesktopStoredLanguage(locale: LOCALE_MAP): DesktopStoredLanguage {
  return locale === LOCALE_MAP.ZH_HANS ? 'zh' : locale;
}

export function fromDesktopStoredLanguage(
  raw?: string | null,
  region: LocaleRegion = 'overseas',
): LOCALE_MAP | null {
  return normalizeLocale(raw, region);
}

export function isSupportedDesktopLanguage(
  raw: unknown,
  region: LocaleRegion = 'overseas',
): raw is DesktopStoredLanguage {
  if (typeof raw !== 'string') return false;
  if (raw === 'en' || raw === 'zh') return true;
  if (region === 'overseas') {
    return raw === 'ru' || raw === 'de' || raw === 'es' || raw === 'pt-BR';
  }
  return false;
}

/**
 * Map canonical UI locale to API query `lang` parameter for Starling (project 300):
 * zh-Hans -> 'zh', en -> 'en', ru -> 'ru', de -> 'de', es -> 'es', pt-BR -> 'pt-BR'.
 */
export function toApiLangParam(
  locale?: string | null,
  fallbackRegion: LocaleRegion = 'overseas',
): DesktopStoredLanguage {
  const normalized = normalizeLocale(locale, fallbackRegion);
  if (normalized) return toDesktopStoredLanguage(normalized);
  return fallbackRegion === 'cn' ? 'zh' : 'en';
}
