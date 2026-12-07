import { isMemoryV2Enabled, MEMORY_V2_DEFAULTS, type MemoryConfig } from '@mavis/config';
import type { MemoryV2Config } from './contracts.js';

export type MemoryV2ConfigOverrides = Partial<MemoryV2Config>;

/** 显式 undefined 保持应用配置的默认值。 */
export function resolveMemoryV2Config(overrides: MemoryV2ConfigOverrides = {}): MemoryV2Config {
  return {
    ...MEMORY_V2_DEFAULTS,
    // 直接装配领域服务沿用显式启用语义；应用总开关由完整配置入口合成。
    active: true,
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
    enabled: isMemoryV2Enabled({ v2: overrides }),
  };
}

export type MemorySystemAppConfig = Partial<Omit<MemoryConfig, 'v2'>> & {
  readonly v2?: Partial<MemoryConfig['v2']>;
};

/** 保留持久偏好，领域服务只消费当前有效权限。 */
export function resolveMemorySystemConfig(memory: MemorySystemAppConfig = {}): MemoryV2Config {
  // `memory.enabled` 只控制 V1 注入；V2 启用引导选择"放弃旧记忆"时会把它写成 false。
  const active = isMemoryV2Enabled(memory);
  const preferences = resolveMemoryV2Config(memory.v2);
  return {
    ...preferences,
    active,
    // 旧服务仍读取嵌套版本字段；统一映射为有效启用状态。
    enabled: active,
    writeEnabled: active && preferences.writeEnabled,
    recallEnabled: active && preferences.recallEnabled,
  };
}
