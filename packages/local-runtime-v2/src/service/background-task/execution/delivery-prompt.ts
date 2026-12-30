import type { BackgroundTask } from '@mavis/background-task/local';

export interface BackgroundTaskDeliveryPromptEntry {
  readonly taskId: string;
  readonly status: BackgroundTask['status'];
  readonly description?: string;
  readonly endedAt?: number;
}

const PROMPT_PREFIX =
  '<background-task-finished>\nLocal background tasks have finished in this conversation.\n';
const PROMPT_SUFFIX = [
  'Use task_output with each task_id to read the results, then report the relevant results to the user as a normal assistant reply in this conversation.',
  'Do not mention this internal notice unless it is necessary to explain the results.',
  '</background-task-finished>',
].join('\n');
const TASK_TAG_PATTERN =
  /^ {2}<task task_id="([^"]*)" status="([^"]*)"(?: description="([^"]*)")?(?: ended_at_ms="(-?\d+)")?\/>(\n|$)/u;

export function buildBackgroundTaskDeliveryPrompt(
  tasks: readonly BackgroundTaskDeliveryPromptEntry[],
): string {
  return [
    '<background-task-finished>',
    'Local background tasks have finished in this conversation.',
    ...tasks.map((task) => {
      const description = task.description
        ? ` description="${escapeXmlAttribute(task.description)}"`
        : '';
      const endedAt = task.endedAt === undefined ? '' : ` ended_at_ms="${task.endedAt}"`;
      return `  <task task_id="${escapeXmlAttribute(task.taskId)}" status="${task.status}"${description}${endedAt}/>`;
    }),
    PROMPT_SUFFIX,
  ].join('\n');
}

/**
 * Extracts the trusted task previews carried inside a `<background-task-finished>`
 * prompt so partial batch trimming needs no evictable out-of-band cache.
 */
export function parseBackgroundTaskDeliveryPromptTasks(
  text: string,
): readonly BackgroundTaskDeliveryPromptEntry[] | undefined {
  if (!text.startsWith(PROMPT_PREFIX) || !text.endsWith(`\n${PROMPT_SUFFIX}`)) return undefined;
  let rest = text.slice(PROMPT_PREFIX.length, text.length - PROMPT_SUFFIX.length - 1);
  if (!rest) return undefined;
  const entries: BackgroundTaskDeliveryPromptEntry[] = [];
  while (rest.length > 0) {
    const consumed = consumeNextTaskTag(rest);
    if (!consumed) return undefined;
    entries.push(consumed.entry);
    rest = consumed.rest;
  }
  return entries;
}

function consumeNextTaskTag(
  source: string,
): { readonly entry: BackgroundTaskDeliveryPromptEntry; readonly rest: string } | undefined {
  const match = TASK_TAG_PATTERN.exec(source);
  if (!match) return undefined;
  const [whole, rawTaskId = '', rawStatus = '', rawDescription, rawEndedAt, sep = ''] = match;
  if (sep === '' && whole.length !== source.length) return undefined;
  const entry: {
    taskId: string;
    status: BackgroundTask['status'];
    description?: string;
    endedAt?: number;
  } = {
    taskId: unescapeXmlAttribute(rawTaskId),
    status: rawStatus as BackgroundTask['status'],
  };
  if (rawDescription !== undefined) entry.description = unescapeXmlAttribute(rawDescription);
  if (rawEndedAt !== undefined) entry.endedAt = Number(rawEndedAt);
  return { entry, rest: source.slice(whole.length) };
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;')
    .replaceAll('\n', '&#10;');
}

function unescapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&#10;', '\n')
    .replaceAll('&#13;', '\r')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}
