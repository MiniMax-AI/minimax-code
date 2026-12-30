/**
 * Continue an ordinary conversation once the account's 5h Token Plan window
 * resets. Default on; the user turns it off in Settings. Every step that cannot
 * be proven falls back to the failed Turn and its Retry action.
 */
export interface QuotaAutoResumeConfig {
  enabled?: boolean;
}

/** Default on: waiting out a 5h window needs no user action. */
export const QUOTA_AUTO_RESUME_DEFAULTS: Readonly<QuotaAutoResumeConfig> = { enabled: true };

export function parseQuotaAutoResumeConfig(raw: Record<string, unknown>): QuotaAutoResumeConfig {
  const value = raw.quotaAutoResume;
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return { ...QUOTA_AUTO_RESUME_DEFAULTS };
  }
  const enabled = (value as Record<string, unknown>).enabled;
  return {
    enabled: typeof enabled === 'boolean' ? enabled : QUOTA_AUTO_RESUME_DEFAULTS.enabled,
  };
}
