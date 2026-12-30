import { resolveSupportedRuntimeLocale } from '@mavis/shared/runtime-i18n';

const PERMISSION_MODE_OPTIONS = [
  {
    value: 'default',
    labelI18n: {
      zhHans: '主动询问',
      en: 'Ask for approval',
      ru: 'Запрашивать подтверждение',
      de: 'Um Genehmigung bitten',
      es: 'Pedir aprobación',
      ptBR: 'Pedir aprovação',
    },
    descriptionI18n: {
      zhHans: '需要权限时主动询问确认',
      en: 'Ask for confirmation when permission is required',
      ru: 'Запрашивать подтверждение, когда требуется разрешение',
      de: 'Bestätigung anfordern, wenn eine Berechtigung erforderlich ist',
      es: 'Solicitar confirmación cuando se requiera permiso',
      ptBR: 'Solicitar confirmação quando uma permissão for necessária',
    },
  },
  {
    value: 'auto',
    labelI18n: {
      zhHans: '智能授权',
      en: 'Smart authorization',
      ru: 'Умная авторизация',
      de: 'Intelligente Autorisierung',
      es: 'Autorización inteligente',
      ptBR: 'Autorização inteligente',
    },
    descriptionI18n: {
      zhHans: 'AI 判断操作安全性，仅高风险时询问',
      en: 'AI evaluates risk, only asks on high-risk ops',
      ru: 'ИИ оценивает риск и спрашивает только при опасных операциях',
      de: 'KI bewertet das Risiko und fragt nur bei riskanten Aktionen',
      es: 'La IA evalúa el riesgo y solo pregunta en operaciones de alto riesgo',
      ptBR: 'A IA avalia o risco e pergunta apenas em operações de alto risco',
    },
  },
  {
    value: 'bypassPermissions',
    labelI18n: {
      zhHans: '始终授权',
      en: 'Full access',
      ru: 'Полный доступ',
      de: 'Vollzugriff',
      es: 'Acceso completo',
      ptBR: 'Acesso total',
    },
    descriptionI18n: {
      zhHans: '跳过所有权限检查，不再弹出授权确认',
      en: 'Skip all permission checks, no confirmation',
      ru: 'Пропускать все проверки разрешений без подтверждения',
      de: 'Alle Berechtigungsprüfungen ohne Bestätigung überspringen',
      es: 'Omitir todas las comprobaciones de permisos sin confirmación',
      ptBR: 'Ignorar todas as verificações de permissão, sem confirmação',
    },
  },
  {
    value: 'acceptEdits',
    labelI18n: {
      zhHans: '接受编辑',
      en: 'Accept Edits',
      ru: 'Принимать правки',
      de: 'Bearbeitungen akzeptieren',
      es: 'Aceptar ediciones',
      ptBR: 'Aceitar edições',
    },
    descriptionI18n: {
      zhHans: '允许读写，阻止命令',
      en: 'Allow read & write, block commands',
      ru: 'Разрешить чтение и запись, блокировать команды',
      de: 'Lesen und Schreiben erlauben, Befehle blockieren',
      es: 'Permitir lectura y escritura, bloquear comandos',
      ptBR: 'Permitir leitura e escrita, bloquear comandos',
    },
  },
  {
    value: 'off',
    labelI18n: {
      zhHans: '关闭权限检查',
      en: 'Disable Permission Checks',
      ru: 'Отключить проверку разрешений',
      de: 'Berechtigungsprüfungen deaktivieren',
      es: 'Desactivar comprobaciones de permisos',
      ptBR: 'Desativar verificações de permissão',
    },
    descriptionI18n: {
      zhHans: '关闭权限检查流程，仅供内部或无人值守场景使用',
      en: 'Disable the permission-check pipeline for internal or unattended scenarios',
      ru: 'Отключить конвейер проверки разрешений для внутренних или автономных сценариев',
      de: 'Berechtigungsprüfung für interne oder unbeaufsichtigte Szenarien deaktivieren',
      es: 'Desactivar la verificación de permisos para escenarios internos o desatendidos',
      ptBR: 'Desativar o fluxo de verificação de permissões para cenários internos ou autônomos',
    },
  },
] as const;

export type LocalPermissionModeString = (typeof PERMISSION_MODE_OPTIONS)[number]['value'];

const VALID_PERMISSION_MODES = new Set<string>(PERMISSION_MODE_OPTIONS.map((item) => item.value));

export function isLocalPermissionModeString(value: unknown): value is LocalPermissionModeString {
  return typeof value === 'string' && VALID_PERMISSION_MODES.has(value);
}

export function normalizePermissionModeConfigBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const mode = body.permissionMode;
  if (!isLocalPermissionModeString(mode)) return body;
  return {
    ...body,
    permissionMode: mode,
  };
}

const EXPOSED_PERMISSION_MODE_VALUES = new Set(['default', 'auto', 'bypassPermissions']);

export type PermissionModeOptionLocale =
  keyof (typeof PERMISSION_MODE_OPTIONS)[number]['labelI18n'];

function resolvePermissionModeOptionLocale(): PermissionModeOptionLocale {
  const locale =
    resolveSupportedRuntimeLocale(process.env.MAVIS_ELECTRON_LOCALE) ??
    resolveSupportedRuntimeLocale(
      process.env.NEXT_PUBLIC_LOCALE ||
        Intl.DateTimeFormat().resolvedOptions().locale ||
        process.env.LANG,
    ) ??
    'en';
  if (locale === 'zh-Hans') return 'zhHans';
  if (locale === 'pt-BR') return 'ptBR';
  return locale;
}

export function buildPermissionModeOptionsResponse(
  locale: PermissionModeOptionLocale = resolvePermissionModeOptionLocale(),
): Array<{
  value: string;
  label_i18n: string;
  description_i18n: string;
}> {
  return PERMISSION_MODE_OPTIONS.filter((item) =>
    EXPOSED_PERMISSION_MODE_VALUES.has(item.value),
  ).map((item) => ({
    value: item.value,
    label_i18n: item.labelI18n[locale],
    description_i18n: item.descriptionI18n[locale],
  }));
}
