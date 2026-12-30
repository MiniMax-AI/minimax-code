import { LOCALE_MAP, normalizeLocale } from './locale.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FOUR_DAYS_MS = 4 * DAY_MS;
const RECENT_CALENDAR_DAYS = 7;

type ProductTimeLocale = 'en' | 'zh' | 'ru' | 'de' | 'es' | 'pt-BR';

const WEEKDAYS: Readonly<Record<ProductTimeLocale, readonly string[]>> = {
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
  zh: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
  ru: ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'],
  de: ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'],
  es: ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'],
  'pt-BR': ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'],
};

const LONG_WEEKDAYS: typeof WEEKDAYS = {
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
  zh: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
  ru: ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'],
  de: ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'],
  es: ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'],
  'pt-BR': [
    'Domingo',
    'Segunda-feira',
    'Terça-feira',
    'Quarta-feira',
    'Quinta-feira',
    'Sexta-feira',
    'Sábado',
  ],
};

const MONTHS: Readonly<Record<Exclude<ProductTimeLocale, 'zh'>, readonly string[]>> = {
  en: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
  ru: [
    'января',
    'февраля',
    'марта',
    'апреля',
    'мая',
    'июня',
    'июля',
    'августа',
    'сентября',
    'октября',
    'ноября',
    'декабря',
  ],
  de: [
    'Januar',
    'Februar',
    'März',
    'April',
    'Mai',
    'Juni',
    'Juli',
    'August',
    'September',
    'Oktober',
    'November',
    'Dezember',
  ],
  es: [
    'enero',
    'febrero',
    'marzo',
    'abril',
    'mayo',
    'junio',
    'julio',
    'agosto',
    'septiembre',
    'octubre',
    'noviembre',
    'diciembre',
  ],
  'pt-BR': [
    'janeiro',
    'fevereiro',
    'março',
    'abril',
    'maio',
    'junho',
    'julho',
    'agosto',
    'setembro',
    'outubro',
    'novembro',
    'dezembro',
  ],
};

const NOW_LABELS: Readonly<Record<ProductTimeLocale, string>> = {
  en: 'Now',
  zh: '刚刚',
  ru: 'Сейчас',
  de: 'Jetzt',
  es: 'Ahora',
  'pt-BR': 'Agora',
};

const TODAY_LABELS: Readonly<Record<ProductTimeLocale, string>> = {
  en: 'Today',
  zh: '今天',
  ru: 'Сегодня',
  de: 'Heute',
  es: 'Hoy',
  'pt-BR': 'Hoje',
};

const YESTERDAY_LABELS: Readonly<Record<ProductTimeLocale, string>> = {
  en: 'Yesterday',
  zh: '昨天',
  ru: 'Вчера',
  de: 'Gestern',
  es: 'Ayer',
  'pt-BR': 'Ontem',
};

const DEFAULT_TIME_ZONE = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
})();

const formatterCache = new Map<string, Intl.DateTimeFormat>();

export type ProductTimePreset =
  | 'social-precise'
  | 'social-compact'
  | 'inbox-compact'
  | 'message-divider'
  | 'bunny-message-divider'
  | 'community-relative'
  | 'task-relative'
  | 'common-precise'
  | 'common-date'
  | 'audit-datetime'
  | 'audit-date'
  | 'share-version-date'
  | 'subscription-date';

export interface ProductTimeOptions {
  preset: ProductTimePreset;
  /** Runtime locale. Supports zh, en, ru, de, es, pt-BR; unknown locales fall back to en. */
  locale?: string;
  /** Injectable clock for deterministic rendering and tests. Defaults to Date.now(). */
  nowMs?: number;
  /** IANA timezone used for calendar boundaries. Defaults to the user's local timezone. */
  timeZone?: string;
  /** Social timestamps use short weekday names unless the surface requires full names. */
  weekday?: 'short' | 'long';
}

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;

  const formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

function getZonedDateParts(timestampMs: number, timeZone: string): ZonedDateParts {
  const values: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of getFormatter(timeZone).formatToParts(timestampMs)) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function resolveLocale(locale?: string): ProductTimeLocale {
  const normalized = normalizeLocale(locale);
  return normalized === LOCALE_MAP.ZH_HANS ? 'zh' : (normalized ?? 'en');
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

function formatTime(parts: ZonedDateParts): string {
  return `${padTwo(parts.hour)}:${padTwo(parts.minute)}`;
}

function isSameDay(left: ZonedDateParts, right: ZonedDateParts): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day;
}

function formatDate(
  parts: ZonedDateParts,
  locale: ProductTimeLocale,
  includeYear: boolean,
  separator?: string,
): string {
  if (locale === 'zh') {
    const sep = separator ?? '-';
    const monthDay = `${padTwo(parts.month)}${sep}${padTwo(parts.day)}`;
    return includeYear ? `${parts.year}${sep}${monthDay}` : monthDay;
  }
  if (locale === 'ru' || locale === 'de') {
    const sep = separator ?? '.';
    const dayMonth = `${padTwo(parts.day)}${sep}${padTwo(parts.month)}`;
    return includeYear ? `${dayMonth}${sep}${parts.year}` : dayMonth;
  }
  if (locale === 'es' || locale === 'pt-BR') {
    const sep = separator ?? '/';
    const dayMonth = `${padTwo(parts.day)}${sep}${padTwo(parts.month)}`;
    return includeYear ? `${dayMonth}${sep}${parts.year}` : dayMonth;
  }
  const sep = separator ?? '/';
  const monthDay = `${padTwo(parts.month)}${sep}${padTwo(parts.day)}`;
  return includeYear ? `${monthDay}${sep}${parts.year}` : monthDay;
}

function formatDateTime(
  parts: ZonedDateParts,
  locale: ProductTimeLocale,
  includeYear: boolean,
): string {
  return `${formatDate(parts, locale, includeYear)} ${formatTime(parts)}`;
}

function calendarDayIndex(parts: ZonedDateParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day) / DAY_MS;
}

function formatWeekday(
  parts: ZonedDateParts,
  locale: ProductTimeLocale,
  style: ProductTimeOptions['weekday'],
): string {
  const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const labels = style === 'long' ? LONG_WEEKDAYS[locale] : WEEKDAYS[locale];
  return labels[weekday] ?? labels[0]!;
}

function formatSocialTime(
  timestampMs: number,
  nowMs: number,
  timestamp: ZonedDateParts,
  now: ZonedDateParts,
  locale: ProductTimeLocale,
  preset: 'social-precise' | 'social-compact' | 'inbox-compact',
  weekdayStyle: ProductTimeOptions['weekday'],
): string {
  const precise = preset === 'social-precise';
  const date = formatDate(
    timestamp,
    locale,
    timestamp.year !== now.year,
    preset === 'inbox-compact' ? '/' : undefined,
  );
  const absoluteLabel = precise ? `${date} ${formatTime(timestamp)}` : date;
  if (timestampMs > nowMs) return absoluteLabel;

  const elapsedMs = nowMs - timestampMs;
  if (elapsedMs < MINUTE_MS) return NOW_LABELS[locale];
  if (isSameDay(timestamp, now)) return formatTime(timestamp);

  const dayDelta = calendarDayIndex(now) - calendarDayIndex(timestamp);
  if (dayDelta === 1) {
    return `${YESTERDAY_LABELS[locale]} ${formatTime(timestamp)}`;
  }
  if (dayDelta > 1 && dayDelta < RECENT_CALENDAR_DAYS) {
    const weekday = formatWeekday(timestamp, locale, weekdayStyle);
    return precise ? `${weekday} ${formatTime(timestamp)}` : weekday;
  }

  return absoluteLabel;
}

function formatCommunityRelativeUnit(
  value: number,
  unit: 'm' | 'h' | 'd',
  locale: ProductTimeLocale,
): string {
  switch (locale) {
    case 'zh':
      return unit === 'm' ? `${value}分钟前` : unit === 'h' ? `${value}小时前` : `${value}天前`;
    case 'ru':
      return unit === 'm' ? `${value} мин` : unit === 'h' ? `${value} ч` : `${value} дн`;
    case 'de':
      return unit === 'm' ? `${value} Min.` : unit === 'h' ? `${value} Std.` : `${value} T.`;
    case 'es':
      return unit === 'm' ? `${value} min` : unit === 'h' ? `${value} h` : `${value} d`;
    case 'pt-BR':
      return unit === 'm' ? `${value} min` : unit === 'h' ? `${value} h` : `${value} d`;
    default:
      return `${value}${unit}`;
  }
}

function formatCommunityTime(
  timestampMs: number,
  nowMs: number,
  timestamp: ZonedDateParts,
  now: ZonedDateParts,
  locale: ProductTimeLocale,
): string {
  const sameYear = timestamp.year === now.year;
  if (timestampMs > nowMs) return formatDate(timestamp, locale, !sameYear);

  const elapsedMs = nowMs - timestampMs;
  if (elapsedMs < MINUTE_MS) return NOW_LABELS[locale];
  if (elapsedMs < HOUR_MS) {
    return formatCommunityRelativeUnit(Math.floor(elapsedMs / MINUTE_MS), 'm', locale);
  }
  if (elapsedMs < DAY_MS) {
    return formatCommunityRelativeUnit(Math.floor(elapsedMs / HOUR_MS), 'h', locale);
  }
  if (elapsedMs < FOUR_DAYS_MS) {
    return formatCommunityRelativeUnit(Math.floor(elapsedMs / DAY_MS), 'd', locale);
  }

  return formatDate(timestamp, locale, !sameYear);
}

function formatTaskRelativeUnit(
  value: number,
  unit: 'm' | 'h' | 'd' | 'w' | 'mo' | 'y',
  locale: ProductTimeLocale,
): string {
  switch (locale) {
    case 'zh':
      return unit === 'm'
        ? `${value}分钟前`
        : unit === 'h'
          ? `${value}小时前`
          : unit === 'd'
            ? `${value}天前`
            : unit === 'w'
              ? `${value}周前`
              : unit === 'mo'
                ? `${value}个月前`
                : `${value}年前`;
    case 'ru':
      return unit === 'm'
        ? `${value} мин назад`
        : unit === 'h'
          ? `${value} ч назад`
          : unit === 'd'
            ? `${value} дн назад`
            : unit === 'w'
              ? `${value} нед назад`
              : unit === 'mo'
                ? `${value} мес назад`
                : `${value} г назад`;
    case 'de':
      return unit === 'm'
        ? `vor ${value} Min.`
        : unit === 'h'
          ? `vor ${value} Std.`
          : unit === 'd'
            ? `vor ${value} T.`
            : unit === 'w'
              ? `vor ${value} Wo.`
              : unit === 'mo'
                ? `vor ${value} Mon.`
                : `vor ${value} J.`;
    case 'es':
      return unit === 'm'
        ? `hace ${value} min`
        : unit === 'h'
          ? `hace ${value} h`
          : unit === 'd'
            ? `hace ${value} d`
            : unit === 'w'
              ? `hace ${value} sem`
              : unit === 'mo'
                ? `hace ${value} mes`
                : `hace ${value} a`;
    case 'pt-BR':
      return unit === 'm'
        ? `há ${value} min`
        : unit === 'h'
          ? `há ${value} h`
          : unit === 'd'
            ? `há ${value} d`
            : unit === 'w'
              ? `há ${value} sem`
              : unit === 'mo'
                ? `há ${value} m`
                : `há ${value} a`;
    default:
      return `${value}${unit} ago`;
  }
}

function formatTaskTime(
  timestampMs: number,
  nowMs: number,
  timestamp: ZonedDateParts,
  now: ZonedDateParts,
  locale: ProductTimeLocale,
): string {
  if (timestampMs > nowMs) return formatDate(timestamp, locale, timestamp.year !== now.year);

  const elapsedMs = nowMs - timestampMs;
  if (elapsedMs < MINUTE_MS) return NOW_LABELS[locale];
  if (elapsedMs < HOUR_MS) {
    return formatTaskRelativeUnit(Math.floor(elapsedMs / MINUTE_MS), 'm', locale);
  }
  if (elapsedMs < DAY_MS) {
    return formatTaskRelativeUnit(Math.floor(elapsedMs / HOUR_MS), 'h', locale);
  }

  const days = Math.floor(elapsedMs / DAY_MS);
  if (days < 7) return formatTaskRelativeUnit(days, 'd', locale);
  if (days < 30) return formatTaskRelativeUnit(Math.floor(days / 7), 'w', locale);
  if (days < 365) return formatTaskRelativeUnit(Math.floor(days / 30), 'mo', locale);
  return formatTaskRelativeUnit(Math.floor(days / 365), 'y', locale);
}

function formatSubscriptionDate(timestamp: ZonedDateParts, locale: ProductTimeLocale): string {
  if (locale === 'zh') {
    return `${timestamp.year}年${timestamp.month}月${timestamp.day}日`;
  }
  const monthName = MONTHS[locale][timestamp.month - 1];
  switch (locale) {
    case 'ru':
      return `${timestamp.day} ${monthName} ${timestamp.year} г.`;
    case 'de':
      return `${timestamp.day}. ${monthName} ${timestamp.year}`;
    case 'es':
      return `${timestamp.day} de ${monthName} de ${timestamp.year}`;
    case 'pt-BR':
      return `${timestamp.day} de ${monthName} de ${timestamp.year}`;
    default:
      return `${monthName} ${timestamp.day}, ${timestamp.year}`;
  }
}

/**
 * Project-wide UI timestamp calculator.
 *
 * Input must be Unix milliseconds. Choose a semantic preset instead of assembling date patterns
 * at a call site. See `.harness/docs/design/time-display.md` for preset selection and exclusions.
 */
export function formatProductTime(
  timestampMs: number | null | undefined,
  options: ProductTimeOptions,
): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return '';

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) return '';

  const locale = resolveLocale(options.locale);
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  const timestamp = getZonedDateParts(timestampMs, timeZone);
  const now = getZonedDateParts(nowMs, timeZone);
  const sameYear = timestamp.year === now.year;

  switch (options.preset) {
    case 'social-precise':
    case 'social-compact':
    case 'inbox-compact':
      return formatSocialTime(
        timestampMs,
        nowMs,
        timestamp,
        now,
        locale,
        options.preset,
        options.weekday,
      );
    case 'bunny-message-divider':
    case 'message-divider': {
      // A divider is rendered once and stays, so it never uses "Now" or weekday-only dates.
      if (isSameDay(timestamp, now)) {
        const clock = formatTime(timestamp);
        return options.preset === 'bunny-message-divider'
          ? `${TODAY_LABELS[locale]} ${clock}`
          : clock;
      }
      if (calendarDayIndex(now) - calendarDayIndex(timestamp) === 1) {
        return `${YESTERDAY_LABELS[locale]} ${formatTime(timestamp)}`;
      }
      return formatDateTime(timestamp, locale, !sameYear);
    }
    case 'community-relative':
      return formatCommunityTime(timestampMs, nowMs, timestamp, now, locale);
    case 'task-relative':
      return formatTaskTime(timestampMs, nowMs, timestamp, now, locale);
    case 'common-precise':
      return isSameDay(timestamp, now)
        ? formatTime(timestamp)
        : formatDateTime(timestamp, locale, !sameYear);
    case 'common-date':
      return isSameDay(timestamp, now)
        ? formatTime(timestamp)
        : formatDate(timestamp, locale, !sameYear);
    case 'audit-datetime':
      return formatDateTime(timestamp, locale, true);
    case 'share-version-date':
      return `${String(timestamp.year).slice(-2)}.${String(timestamp.month).padStart(2, '0')}.${String(timestamp.day).padStart(2, '0')}`;
    case 'audit-date':
      return formatDate(timestamp, locale, true);
    case 'subscription-date':
      return formatSubscriptionDate(timestamp, locale);
  }
}
