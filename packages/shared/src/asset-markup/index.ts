/**
 * Shared asset-markup toolkit: deliver-assets/media parsing, message-level
 * asset collection, and the markdown/data-url helpers they depend on.
 * Consumed by both the UI (rendering + Workspace collector) and the
 * local-runtime session asset indexer.
 */
export * from './data-url.js';
export * from './markdown-protected.js';
export * from './deliver-assets.js';
export * from './message-assets.js';
export * from './artifact-role.js';

export { MarkdownProtectedText } from './markdown-protected.js';
