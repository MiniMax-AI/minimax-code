/** Product-internal tool lifecycle handlers. Custom hooks belong to Plugins. */
export { HookRegistry } from './hook-registry.js';
export type { HookRegistration, PreToolUseInput, PreToolUseOutput, PostToolUseInput, PostToolUseOutput } from './engine-types.js';
export { configureHookRegistryHost } from './initialize.js';
