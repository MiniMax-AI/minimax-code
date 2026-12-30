/**
 * The address rule for plugin links (`Link` and links in plugin `Markdown`): only `https:` and
 * `http://localhost` open, without user info, judged on the normalized `URL` and opened as that.
 */

export const LINK_HREF_MAX_LENGTH = 2048;

/**
 * ASCII control characters, and U+FFFD: no real address has it, and the Markdown parser writes it
 * in place of a NUL, so refusing it keeps Markdown and `Link` agreeing on a NUL-bearing address.
 */
// eslint-disable-next-line no-control-regex -- the rule refuses ASCII control characters
const REFUSED_CHARACTER = /[\u0000-\u001f\u007f\ufffd]/;

/**
 * The normalized address to open, or `undefined` when the address is not allowed.
 * `LINK_HREF_MAX_LENGTH` caps both the address as written and the normalized one.
 */
export function resolveLinkHref(href: string): string | undefined {
  if (href.length > LINK_HREF_MAX_LENGTH || REFUSED_CHARACTER.test(href)) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  const allowed =
    url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
  if (!allowed || url.username !== '' || url.password !== '') return undefined;
  return url.href.length > LINK_HREF_MAX_LENGTH ? undefined : url.href;
}
