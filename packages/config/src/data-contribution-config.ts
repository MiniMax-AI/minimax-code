/**
 * "数据用于优化体验" 开关。默认开启。
 *
 * 决定本机运行时是否上报 eval 轨迹的唯一真相就是 `config.yaml` 里的
 * `dataContribution.enabled`；服务端账号偏好只在存量用户升级时被读取一次用于迁移。
 * TUI 与 Electron 共用同一份 `config.yaml`，所以两端行为一致。
 *
 * 读取一律 fail-open 到默认值 —— 这个开关只影响best-effort 遥测，任何解析/IO 异常
 * 都不得让调用方抛错。
 */
export interface DataContributionConfig {
  /** 是否允许把对话内容用于优化体验(运行时 eval 轨迹上报)。 */
  enabled: boolean;
  /**
   * 解析时生成,区分产品默认值和配置文件里的显式取值;不从配置文件读取。
   *
   * 存在的唯一理由是给 Desktop 设置面板一个判据:这台机器到底有没有本地开关。
   * 从「开关只存在于账号偏好」的旧版本升级上来的用户,`config.yaml` 里没有
   * `dataContribution`,面板需要据此把账号上的旧偏好迁过来一次,而不是拿默认值
   * 覆盖掉人家亲手关过的开关。参考 `ReviewConfig.modeSource`。
   */
  enabledSource?: 'default' | 'explicit';
}

export const DATA_CONTRIBUTION_CONFIG_DEFAULTS: DataContributionConfig = {
  enabled: true,
  enabledSource: 'default',
};

export function parseDataContributionConfig(
  raw: Record<string, unknown>,
  defaults: DataContributionConfig = DATA_CONTRIBUTION_CONFIG_DEFAULTS,
): DataContributionConfig {
  const rawDataContribution = raw.dataContribution;
  if (
    rawDataContribution == null ||
    typeof rawDataContribution !== 'object' ||
    Array.isArray(rawDataContribution)
  ) {
    return { ...defaults, enabledSource: 'default' };
  }
  const obj = rawDataContribution as Record<string, unknown>;
  const hasExplicitEnabled = typeof obj.enabled === 'boolean';
  return {
    enabled: hasExplicitEnabled ? (obj.enabled as boolean) : defaults.enabled,
    enabledSource: hasExplicitEnabled ? 'explicit' : 'default',
  };
}

/**
 * 从一个 config getter 里读开关，永不抛错。
 *
 * 传 getter 而不是 config 对象，是为了让调用方每次求值都拿到最新的 `config.yaml`
 * 结果(`getConfig()` 自带进程内缓存，写盘方会 `resetConfig()`),这样用户在设置里
 * 改完开关后无需重启进程即可生效。
 */
export function readDataContributionEnabled(
  configGetter: () => { dataContribution?: Partial<DataContributionConfig> } | undefined,
): boolean {
  try {
    const value = configGetter()?.dataContribution?.enabled;
    return typeof value === 'boolean' ? value : DATA_CONTRIBUTION_CONFIG_DEFAULTS.enabled;
  } catch {
    return DATA_CONTRIBUTION_CONFIG_DEFAULTS.enabled;
  }
}
