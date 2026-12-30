/**
 * Inline budget of the Runtime's JSON `/file/content` route (remote control). Desktop previews
 * read ranges instead and are bounded by `TEXT_PREVIEW_FULL_LOAD_MAX_BYTES`.
 */
export const TEXT_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
/**
 * Largest text a preview decodes into one string. V8 caps a string near 512 Mi code units and
 * the renderer briefly holds the bytes next to the decoded text, so a larger file shows its
 * first window of this size (cut at a line end) instead of the whole file.
 */
export const TEXT_PREVIEW_FULL_LOAD_MAX_BYTES = 256 * 1024 * 1024;
export const TEXT_PREVIEW_TOO_LARGE = 'TEXT_PREVIEW_TOO_LARGE';
