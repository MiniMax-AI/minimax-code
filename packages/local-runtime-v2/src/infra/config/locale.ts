import type { MavisRegion } from '@mavis/config';
import { toApiLangParam } from '@mavis/shared/locale';
import { resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';

/** 无桌面 UI 的宿主沿用部署区默认值，不用 CLI / SSH 主机的系统语言替代。 */
export function resolveRuntimeApiLang(region: MavisRegion) {
  return toApiLangParam(process.env.MAVIS_ELECTRON_LOCALE, region === 'cn' ? 'cn' : 'overseas');
}

/** Electron locale first; system locale fallback for CLI/headless hosts. */
export function resolveLocalRuntimeLocale(): string {
  return resolveRuntimeProcessLocale();
}
