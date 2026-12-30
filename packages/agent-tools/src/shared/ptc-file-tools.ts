/**
 * The file tools a PTC Turn's `run_code` really has, as one English list for the
 * PTC section's first bullet; empty when the Turn has none of them.
 *
 * Desktop (`PTC_TOOL_CALLS.md.hbs` through the `ptcFileTools` helper) and cloud
 * (`cloud/prompt-blocks.ts`) render the same sentence, so the tool names and the
 * joining live here once. The section must never name a tool the Turn does not
 * have, so the caller passes a capability predicate instead of a tool set. Pure:
 * no imports, so the host-neutral `./ptc` closure stays IO-free.
 */
export function formatPtcFileToolList(has: (toolName: string) => boolean): string {
  const names = [
    ...(has('read') ? ['`tools.read` (`r.data.content` holds raw text)'] : []),
    ...(has('grep') ? ['`tools.grep`'] : []),
    ...(has('glob') ? ['`tools.glob`'] : []),
    ...(has('edit') ? ['`tools.edit`'] : []),
    ...(has('write') ? ['`tools.write`'] : []),
  ];
  if (names.length <= 2) return names.join(' and ');
  const last = names[names.length - 1] ?? '';
  return `${names.slice(0, -1).join(', ')}, and ${last}`;
}
