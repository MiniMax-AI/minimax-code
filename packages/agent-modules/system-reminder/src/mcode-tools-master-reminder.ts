import { unwrapSystemReminder, wrapSystemReminderBlocks } from './envelope.js';

/**
 * `<available_skills>` already carries the full two-purpose description of
 * `mcode-tools-master`, so this static head keeps only what changes behavior:
 * the App/Connector mapping, loading the Skill before any `mcode-tools` command,
 * and discovering tools instead of silently substituting `web_search` or
 * hand-written fallbacks.
 */
const MCODE_TOOLS_MASTER_REMINDER = [
  '<mcode-tools-master-reminder>',
  '`App` and `Connector` refer to the same connected integration, accessed alongside multimodal generation/understanding through the `mcode-tools` CLI (load the `mcode-tools-master` Skill before any `mcode-tools` Bash command). When a request asks for multimodal generation/understanding, names an App/service to use, or needs connected workspace/specialized records without a dedicated direct tool, load `mcode-tools-master` and discover matching CLI tools first—report unavailable access or discovery failures plainly rather than silently substituting `web_search` or coding a fallback.',
  '</mcode-tools-master-reminder>',
].join('\n');

const MCODE_TOOLS_MASTER_UNAVAILABLE =
  '<mcode-tools-master-reminder>App = Connector: these names refer to the same connected integration. App/Connector tools require mcode-tools through Bash. The mcode-tools-master Skill is unavailable in this Agent, so App access is unavailable. Do not assume a direct-tool fallback.</mcode-tools-master-reminder>';

/** The full guidance when the mcode-tools-master Skill is available, otherwise the unavailable note. */
export function buildMcodeToolsMasterReminderBlock(enabled: boolean): string {
  return enabled ? MCODE_TOOLS_MASTER_REMINDER : MCODE_TOOLS_MASTER_UNAVAILABLE;
}

export function withMcodeToolsMasterReminder(input: {
  reminderText: string | undefined;
  modelID: string | undefined;
  enabled: boolean;
}): string | undefined {
  const appReminder = buildMcodeToolsMasterReminderBlock(input.enabled);
  const existing = unwrapSystemReminder(input.reminderText);
  return wrapSystemReminderBlocks(existing ? [existing, appReminder] : [appReminder]);
}
