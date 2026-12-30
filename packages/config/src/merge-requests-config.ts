/**
 * Settings of the desktop merge request panel, which reads GitLab merge
 * requests and GitHub pull requests through the user's glab / gh login. The
 * runtime reads these on every use, so an edit applies without a restart.
 */
export interface MergeRequestsConfig {
  /** Seconds between refreshes while the panel is visible. */
  refreshIntervalSec: number;
  /** glab / gh requests per host per hour, shared by every Session. */
  requestBudgetPerHour: number;
  /** Consecutive failed automatic fix rounds before auto-handling pauses and notifies. */
  autoHandleMaxFailures: number;
  /** "Create as draft" starts checked in the create form. */
  createAsDraft: boolean;
  /** The GitHub merge method the merge dialog starts on, when the repository allows it. */
  githubMergeMethod: GithubMergeMethod;
}

/** GitLab follows each merge request's own settings, so only GitHub has a preferred method. */
const GITHUB_MERGE_METHODS = ['squash', 'merge', 'rebase'] as const;

type GithubMergeMethod = (typeof GITHUB_MERGE_METHODS)[number];

export const MERGE_REQUESTS_DEFAULTS: Readonly<MergeRequestsConfig> = {
  refreshIntervalSec: 60,
  requestBudgetPerHour: 120,
  autoHandleMaxFailures: 3,
  createAsDraft: false,
  githubMergeMethod: 'squash',
};

function isGithubMergeMethod(value: unknown): value is GithubMergeMethod {
  return typeof value === 'string' && (GITHUB_MERGE_METHODS as readonly string[]).includes(value);
}

export function parseMergeRequestsConfig(raw: Record<string, unknown>): MergeRequestsConfig {
  const value = raw.mergeRequests;
  const record =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    refreshIntervalSec: positiveInteger(
      record.refreshIntervalSec,
      MERGE_REQUESTS_DEFAULTS.refreshIntervalSec,
    ),
    requestBudgetPerHour: positiveInteger(
      record.requestBudgetPerHour,
      MERGE_REQUESTS_DEFAULTS.requestBudgetPerHour,
    ),
    autoHandleMaxFailures: positiveInteger(
      record.autoHandleMaxFailures,
      MERGE_REQUESTS_DEFAULTS.autoHandleMaxFailures,
    ),
    createAsDraft:
      typeof record.createAsDraft === 'boolean'
        ? record.createAsDraft
        : MERGE_REQUESTS_DEFAULTS.createAsDraft,
    githubMergeMethod: isGithubMergeMethod(record.githubMergeMethod)
      ? record.githubMergeMethod
      : MERGE_REQUESTS_DEFAULTS.githubMergeMethod,
  };
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}
