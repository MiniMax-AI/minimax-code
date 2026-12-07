import type { SystemPromptEnvironmentFacts } from './contracts.js';

/** Formats the `# Environment` layer: the Host's entries, then its rule paragraphs. */
export function environmentContextBlock(facts: SystemPromptEnvironmentFacts): string {
  const rules = facts.rules.length > 0 ? ['', facts.rules.join('\n\n')] : [];
  return ['# Environment', ...facts.entries, ...rules].join('\n');
}
