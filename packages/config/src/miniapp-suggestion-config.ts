/** Proactive composer recommendations, separate from Pad and MiniApp creation. */
export function parseMiniAppSuggestionConfig(raw: Record<string, unknown>) {
  const value = raw.miniAppSuggestion;
  const obj =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    ...(typeof obj.enabledSince === 'number' &&
    Number.isFinite(obj.enabledSince) &&
    obj.enabledSince >= 0
      ? { enabledSince: obj.enabledSince }
      : {}),
  };
}

/**
 * The signed-in account's own MiniApp suggestion switch. The account owns it,
 * so the choice belongs to the account rather than to the machine's config
 * file, and another account on the same machine never inherits it.
 */
export interface MiniAppSuggestionAccountPreference {
  readonly enabled: boolean;
  /** Unix ms of the moment the account last turned the suggestion on. */
  readonly enabledSince?: number;
}

/**
 * Fills the account's own switch into a config snapshot, so the runtime and
 * the config the UI reads see one value. Without an account record the file
 * value stays in charge: the account has not decided yet.
 */
export function withEffectiveMiniAppSuggestion<
  T extends {
    readonly miniAppSuggestion?: {
      readonly enabled?: boolean;
      readonly enabledSince?: number;
    };
  },
>(config: T, account: MiniAppSuggestionAccountPreference | undefined): T {
  if (!account) return config;
  return {
    ...config,
    miniAppSuggestion: {
      enabled: account.enabled,
      ...(typeof account.enabledSince === 'number' ? { enabledSince: account.enabledSince } : {}),
    },
  };
}

/** Account preference supplied by the Runtime's existing preference store. */
export interface MiniAppSuggestionPreferenceStore {
  read(): MiniAppSuggestionAccountPreference | undefined;
  write(enabled: boolean): MiniAppSuggestionAccountPreference | undefined;
}
