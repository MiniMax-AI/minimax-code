import { isDevelopmentBuild } from './development-build.js';

/**
 * 新版 GenUI（`show_widget` + 内置技能 `visualize`）的功能开关，config.yaml `genUi.enabled`。
 * 用户显式切换过就以本地选择为准；未选择时跟随 Apollo `agent_desktop_gen_ui_config` 的 `default_enabled`；
 * 远端未配置或非桌面端时，按构建环境兜底（开发构建默认开，正式版默认关）。
 */
export interface GenUiConfig {
  enabled?: boolean;
}

/** Remote rollout default sourced from Apollo `agent_desktop_gen_ui_config`. */
export interface GenUiRemotePolicy {
  readonly defaultEnabled?: boolean;
}

/**
 * Accepts the Apollo value (`{"default_enabled": boolean}` or JSON string).
 * Missing or invalid values resolve to an empty policy without throwing.
 */
export function parseGenUiRemotePolicy(raw: unknown): GenUiRemotePolicy {
  let decoded: unknown = raw;
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return {};
  const record = decoded as Record<string, unknown>;
  const defaultEnabled = record.default_enabled ?? record.defaultEnabled;
  return {
    ...(typeof defaultEnabled === 'boolean' ? { defaultEnabled } : {}),
  };
}

/**
 * Effective GenUI switch for a session: an explicit local choice always wins;
 * otherwise Apollo `defaultEnabled` decides; otherwise `isDevelopmentBuild()`.
 */
export function resolveGenUiEnabled(
  explicit: boolean | undefined,
  remote: GenUiRemotePolicy | undefined,
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  if (typeof remote?.defaultEnabled === 'boolean') return remote.defaultEnabled;
  return isDevelopmentBuild();
}

/**
 * Fills the effective `genUi.enabled` decision into a config snapshot so both the runtime
 * tool gate and GET/PUT `/config` readers observe one consistent value.
 */
export function withEffectiveGenUi<T extends { readonly genUi?: GenUiConfig }>(
  config: T,
  remote: GenUiRemotePolicy | undefined,
): T {
  const enabled = resolveGenUiEnabled(config.genUi?.enabled, remote);
  return {
    ...config,
    genUi: { ...config.genUi, enabled },
  };
}

export function isGenUiEnabledInConfig(
  config: { readonly genUi?: GenUiConfig } | undefined,
): boolean {
  return resolveGenUiEnabled(config?.genUi?.enabled, undefined);
}
