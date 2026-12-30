export const HTML_PREVIEW_ROUTE = '/mavis/api/file/html-preview';
export const HTML_PREVIEW_TOKEN_BYTES = 18;

// The runtime encodes random bytes as unpadded base64url.
const tokenLength = Math.ceil((HTML_PREVIEW_TOKEN_BYTES * 8) / 6);

export function isHtmlPreviewToken(value: unknown): value is string {
  return typeof value === 'string' && value.length === tokenLength && /^[\w-]+$/u.test(value);
}

// Keep the token and resource path separate before decoding any escaped path separators.
export function parseHtmlPreviewPath(pathname: string) {
  const prefix = `${HTML_PREVIEW_ROUTE}/`;
  if (!pathname.startsWith(prefix)) return;
  const end = pathname.indexOf('/', prefix.length);
  if (end < 0 || end === pathname.length - 1) return;
  const token = pathname.slice(prefix.length, end);
  if (!isHtmlPreviewToken(token)) return;
  return { token, encodedPath: pathname.slice(end + 1) };
}
