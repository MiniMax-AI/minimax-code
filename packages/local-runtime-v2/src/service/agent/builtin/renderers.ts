import { BUNNY_AGENT_RENDERER_ENTRY } from './bunny-prompt.js';
import type { BuiltinAgentRenderer } from './definitions.js';

/** Built-in Agents that render their own prompt, by Agent name; each registers its own entry. */
export const BUILTIN_AGENT_RENDERERS: ReadonlyMap<string, BuiltinAgentRenderer> = new Map([
  BUNNY_AGENT_RENDERER_ENTRY,
]);
