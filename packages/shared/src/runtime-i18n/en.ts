export const EN_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': 'Enter Plan Mode',
  'plan.entry.question': 'Enter Plan Mode for this task?',
  'plan.entry.confirm.label': 'Confirm',
  'plan.entry.confirm.description': 'Investigate and prepare a plan before implementation.',
  'plan.entry.decline.label': 'Decline',
  'plan.entry.decline.description': 'Continue without entering Plan Mode.',
  'plan.implementation.display': 'Implement this plan',
  'questionnaire.noAnswer': 'No answer',
  'questionnaire.others': 'Others',
  'permission.reason.fromPtcPrefix': 'From PTC: ',
  'permission.reason.fromPluginPrefix': 'From plugin ',
  'backgroundTask.defaultBashDisplayName': 'Background Bash',
  'handoff.fallback.empty': '(No summarizable conversation content in the local session.)',
  'handoff.fallback.recentHeader': 'Recent conversation in the local session:',
  'miniappCreation.defaultSessionTitle': 'App Creation',
  'miniappCreation.defaultReferenceTitle': 'Existing Task',
  'miniappCreation.maintenanceRecoveryDisplay':
    'The previous maintenance conversation can no longer be found. Inspect the existing Mini App, restore the maintenance context while keeping the current app and its data, and wait for my change requests.',
  'miniappCreation.defaultCreationRequirement': 'Create a Mini App based on the reference task.',
  'miniappCreation.referenceTaskPrefix': 'Reference task: ',
  'nestedRuntime.deleteGuard':
    'Deletion protection is enabled for this agent session (sandbox filesystem mode "delete_guard"), so MiniMax Code cannot be started inside it. A nested Runtime could create lock and ownership files outside the workspace but would be unable to remove them, leaving stale locks that block later launches. This nested run was stopped before it created any Runtime state. Run MiniMax Code from a terminal outside this agent session.',
  'update.versionedInstalled':
    'MCode {version} is installed. New MCode sessions will use it; running sessions can continue normally.',
  'imNotify.source.fromBunny': 'From Bunny',
  'imNotify.source.fromNamedSession': 'From MiniMax Code session "{title}"',
  'imNotify.source.fromUntitledSession': 'From MiniMax Code',
  'imNotify.source.replyHintSuffix': ' · Reply in the desktop app',
  'imNotify.tag': 'Notice',
  'imNotify.continuation': ' (cont.)',
} as const;

export type RuntimeTranslationKey = keyof typeof EN_RUNTIME_TRANSLATIONS;
export type RuntimeTranslations = Readonly<Record<RuntimeTranslationKey, string>>;
