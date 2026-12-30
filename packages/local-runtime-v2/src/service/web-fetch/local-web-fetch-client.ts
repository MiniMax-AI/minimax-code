import type {
  LocalWebFetchAdapter,
  LocalWebFetchAdapterResult,
  LocalWebFetchCallContext,
  LocalWebFetchRetrievalOutcome,
  LocalWebFetchToolInput,
} from '@mavis/agent-tools/desktop';

import type { LocalWebFetchClientOptions } from './contracts.js';
import { IntranetGuard, type IntranetClassification } from './routing/intranet-guard.js';

const WEB_FETCH_USER_AGENT = 'MiniMaxAgent';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
/** Same ceiling `redirect: 'follow'` uses. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/**
 * A hop guard must not stall a page read behind a slow resolver, but it also
 * must not decide on a lookup that gave up too early: the fetch itself gets
 * 30s, so the guard gets a small fraction of that.
 */
const HOP_GUARD_LOOKUP_TIMEOUT_MS = 2_000;
const TEXT_CONTENT_TYPE_PATTERNS = [
  /^text\//iu,
  /^application\/(?:json|xml|javascript|x-javascript|x-www-form-urlencoded)\b/iu,
  /\+json\b/iu,
  /\+xml\b/iu,
];
export type { LocalWebFetchClientOptions } from './contracts.js';

/** A redirect chain this client refused to follow; reported as a failed read, never thrown. */
class BlockedRedirectChainError extends Error {}

/** The response the chain ended on, with the URL and method that produced it. */
interface ReachedResponse {
  readonly response: Response;
  readonly url: URL;
  readonly method: 'GET' | 'HEAD';
}

export class LocalWebFetchClient implements LocalWebFetchAdapter {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly guard: IntranetGuard;

  constructor(options: LocalWebFetchClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.guard =
      options.guard ??
      new IntranetGuard({
        lookupTimeoutMs: HOP_GUARD_LOOKUP_TIMEOUT_MS,
        dnsCacheTtlMs: 0,
        ...(options.isLearnedIntranetHost
          ? { isLearnedIntranetHost: options.isLearnedIntranetHost }
          : {}),
      });
  }

  async fetch(
    _ctx: LocalWebFetchCallContext,
    input: LocalWebFetchToolInput,
    signal?: AbortSignal,
  ): Promise<LocalWebFetchAdapterResult> {
    const url = normalizeHttpUrl(input.url);
    if (!url) {
      return failure('web_fetch only supports absolute http:// or https:// URLs.', {
        retrievalOutcome: 'invalid_request',
      });
    }
    const method = input.method ?? 'GET';
    const scoped = createScopedAbortSignal(signal, this.timeoutMs);
    try {
      const reached = await this.followRedirects(url, method, scoped.signal);
      return await readFetchResponse(
        reached.response,
        reached.method,
        reached.url.href,
        this.maxBytes,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof BlockedRedirectChainError) {
        return failure(error.message, { retrievalOutcome: 'invalid_request' });
      }
      const timedOut = scoped.signal.aborted;
      return failure(
        timedOut ? 'web_fetch request timed out.' : 'web_fetch network request failed.',
        { retrievalOutcome: 'network_error' },
      );
    } finally {
      scoped.dispose();
    }
  }

  /**
   * Follows redirects one hop at a time: a chain that did not start on an
   * approved intranet host may never hop into a confirmed intranet address
   * (including when the origin DNS check failed). Approved intranet origins
   * keep enterprise SSO bounces working, and unresolvable external names are
   * left to the underlying transport so proxy-resolved redirects are not broken.
   */
  private async followRedirects(
    start: URL,
    method: 'GET' | 'HEAD',
    signal: AbortSignal,
  ): Promise<ReachedResponse> {
    let current = start;
    let currentMethod = method;
    let intranetOrigin: boolean | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await this.fetchImpl(current.href, {
        method: currentMethod,
        headers: { 'User-Agent': WEB_FETCH_USER_AGENT },
        redirect: 'manual',
        signal,
      });
      const location = redirectLocation(response);
      if (!location) return { response, url: current, method: currentMethod };
      await discardBody(response);
      if (hop >= MAX_REDIRECTS) break;
      const next = resolveRedirectTarget(current, location);
      intranetOrigin ??= isConfirmedIntranet(await classifyOriginHost(this.guard, start));
      if (!intranetOrigin && isConfirmedIntranet(await this.guard.classify(next.href))) {
        throw new BlockedRedirectChainError(
          `web_fetch blocked a redirect from a public URL to an address on this device or its private network (${next.host}).`,
        );
      }
      current = next;
      currentMethod = redirectMethod(response.status, currentMethod);
    }
    throw new BlockedRedirectChainError(`web_fetch stopped after ${MAX_REDIRECTS} redirects.`);
  }
}

function isConfirmedIntranet(classification: IntranetClassification): boolean {
  return classification === 'literal' || classification === 'learned' || classification === 'dns';
}

/** Classifies `start`'s host itself so userinfo on a public URL never masquerades as intranet. */
function classifyOriginHost(guard: IntranetGuard, start: URL): Promise<IntranetClassification> {
  if (!start.username && !start.password) return guard.classify(start.href);
  const clean = new URL(start.href);
  clean.username = '';
  clean.password = '';
  return guard.classify(clean.href);
}

function redirectLocation(response: Response): string | undefined {
  if (!REDIRECT_STATUSES.has(response.status)) return undefined;
  const location = response.headers.get('location')?.trim();
  return location || undefined;
}

function resolveRedirectTarget(current: URL, location: string): URL {
  let next: URL;
  try {
    next = new URL(location, current);
  } catch {
    throw new BlockedRedirectChainError(
      'web_fetch received a redirect to an unparseable location.',
    );
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') {
    throw new BlockedRedirectChainError(
      `web_fetch blocked a redirect to a non-HTTP location (${next.protocol}).`,
    );
  }
  return next;
}

/** 303 turns a read into a GET; HEAD stays HEAD, and 301/302/307/308 keep the method. */
function redirectMethod(status: number, method: 'GET' | 'HEAD'): 'GET' | 'HEAD' {
  return status === 303 && method !== 'HEAD' ? 'GET' : method;
}

/** The hop's body is never read; releasing it must not fail the fetch. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Keep following the chain even if the hop's body cannot be cancelled.
  }
}

async function readFetchResponse(
  res: Response,
  method: 'GET' | 'HEAD',
  url: string,
  maxBytes: number,
) {
  const contentType = res.headers.get('content-type') ?? undefined;
  const retryAfter = res.headers.get('retry-after') ?? undefined;
  if (method !== 'HEAD' && !isTextLikeContentType(contentType)) {
    return failure(
      `web_fetch received non-text content${contentType ? ` (${contentType})` : ''}.`,
      {
        res,
        contentType,
        retrievalOutcome: 'non_text',
        retryAfter,
      },
    );
  }
  const body =
    method === 'HEAD'
      ? { text: `HTTP ${res.status} ${res.statusText}`, bytes: 0, truncated: false }
      : await readLimitedResponseText(res, maxBytes);
  return {
    content: body.text,
    status: res.status,
    statusText: res.statusText,
    finalUrl: res.url || url,
    ...(contentType ? { contentType } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    bytes: body.bytes,
    truncated: body.truncated,
    retrievalOutcome: classifyRetrievalOutcome(res.status, contentType, body.text, method),
    base_resp: { status_code: 0 },
  };
}

function classifyRetrievalOutcome(
  status: number,
  contentType: string | undefined,
  content: string,
  method: 'GET' | 'HEAD',
): LocalWebFetchRetrievalOutcome {
  if (status === 404 || status === 410) return 'not_found';
  if (method !== 'GET' || status === 429) {
    return status >= 200 && status < 300 ? 'usable_content' : 'http_error';
  }

  if (isHtmlContentType(contentType)) return classifyHtmlOutcome(status, content);
  return status >= 200 && status < 300 ? 'usable_content' : 'http_error';
}

function classifyHtmlOutcome(status: number, content: string): LocalWebFetchRetrievalOutcome {
  if (looksLikeAccessChallenge(status, content)) return 'access_challenge';
  if (looksLikeLoginPage(status, content)) return 'auth_required';
  if (status < 200 || status >= 300) return 'http_error';
  return looksLikeDynamicHtmlShell(content) ? 'dynamic_page' : 'usable_content';
}

function isHtmlContentType(contentType: string | undefined): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)\b/iu.test(contentType ?? '');
}

function looksLikeLoginPage(status: number, content: string): boolean {
  const forms = content.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/giu);
  for (const formMatch of forms) {
    const isLoginForm = looksLikeLoginForm(status, formMatch[1] ?? '', formMatch[2] ?? '');
    if (isLoginForm && !hasSubstantiveContentOutsideBarrier(content, formMatch[0] ?? '')) {
      return true;
    }
  }

  if (status !== 401) return false;
  const text = visibleText(content);
  return (
    /\b(?:authentication|sign[ -]?in|log[ -]?in)\s+(?:is\s+)?required\b|\bplease\s+(?:sign|log)\s+in\s+to\s+continue\b|(?:请|需要|必须)登录|登录后(?:查看|继续)/iu.test(
      text,
    ) && !hasSubstantiveReadableContent(content)
  );
}

function looksLikeLoginForm(status: number, attributes: string, body: string): boolean {
  const hasPasswordInput =
    /<input\b[^>]*(?:\btype\s*=\s*["']?password\b|\bautocomplete\s*=\s*["']?current-password\b)/iu.test(
      body,
    );
  const hasIdentityInput =
    /<input\b[^>]*(?:\btype\s*=\s*["']?email\b|\bautocomplete\s*=\s*["']?(?:email|username)\b|\bname\s*=\s*["']?(?:email|username|user_name|login)\b)/iu.test(
      body,
    );
  const hasLoginPurpose =
    /(?:\baction|\bid|\bclass|\bname)\s*=\s*["'][^"']*(?:log[ -]?in|sign[ -]?in|auth|oauth|session)[^"']*["']/iu.test(
      attributes,
    ) ||
    /\b(?:log[ -]?in|sign[ -]?in|continue with)\b/iu.test(visibleText(`${attributes} ${body}`));
  return (
    (hasPasswordInput && (hasLoginPurpose || status === 401)) ||
    (hasIdentityInput && hasLoginPurpose)
  );
}

function looksLikeAccessChallenge(status: number, content: string): boolean {
  const hasProviderChallengeMarker =
    /(?:\bcf-(?:challenge|chl|turnstile)|\/cdn-cgi\/challenge-platform\/|\bg-recaptcha\b|\bh-captcha\b|\bpx-captcha\b|\barkose(?:labs)?\b|\bdatadome\b|\bperimeterx\b|_Incapsula_Resource)/iu.test(
      content,
    );
  const challengeForm =
    /<form\b[^>]*(?:\baction|\bid|\bclass)\s*=\s*["'][^"']*(?:captcha|challenge|verify)[^"']*["'][^>]*>[\s\S]*?<\/form>/iu.exec(
      content,
    );
  const hasChallengeLanguage =
    /\b(?:verify(?:ing)? you are human|checking your browser|security check|complete the challenge|enable javascript and cookies to continue)\b/iu.test(
      visibleText(content),
    );

  const isChallengeCandidate =
    (hasProviderChallengeMarker && (status === 403 || hasChallengeLanguage)) ||
    (challengeForm !== null && hasChallengeLanguage);
  return (
    isChallengeCandidate && !hasSubstantiveContentOutsideBarrier(content, challengeForm?.[0] ?? '')
  );
}

function hasSubstantiveContentOutsideBarrier(content: string, barrier: string): boolean {
  const outside = barrier ? content.replace(barrier, ' ') : content;
  return hasSubstantiveReadableContent(outside);
}

function hasSubstantiveReadableContent(content: string): boolean {
  const semanticRegions = content.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/giu);
  for (const region of semanticRegions) {
    if (visibleText(region[2] ?? '').length >= 40) return true;
  }
  return visibleText(content).length >= 80;
}

function looksLikeDynamicHtmlShell(content: string): boolean {
  if (!hasExecutableApplicationScript(content)) return false;

  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(content)?.[1] ?? content;
  const bodyText = visibleText(body);
  const hasOnlyShellText =
    bodyText.length === 0 ||
    /^(?:loading(?:\.{0,3})?|please wait(?:\.{0,3})?|加载中(?:\.{0,3}|…)?|请稍候(?:\.{0,3}|…)?)$/iu.test(
      bodyText,
    );
  if (!hasOnlyShellText) return false;

  const applicationRoots = content.matchAll(
    /<(div|main)\b([^>]*\bid\s*=\s*["'](?:root|app|app-root|__next|__nuxt)["'][^>]*)>([\s\S]*?)<\/\1>/giu,
  );
  for (const rootMatch of applicationRoots) {
    if (isEffectivelyEmptyHtml(rootMatch[3] ?? '')) return true;
  }

  return isEffectivelyEmptyHtml(extractPlainTextFromHtml(body));
}

function hasExecutableApplicationScript(content: string): boolean {
  for (const { attributes, body } of extractHtmlElementBlocks(content, 'script')) {
    const type = /\btype\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1]?.toLowerCase();
    if (type && !['text/javascript', 'application/javascript', 'module'].includes(type)) {
      continue;
    }

    const src = /\bsrc\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1];
    if (src) {
      if (
        !/(?:analytics|google-analytics|googletagmanager|gtag|segment|plausible|matomo|hotjar|clarity|mixpanel|amplitude|newrelic|sentry|pixel)/iu.test(
          src,
        )
      ) {
        return true;
      }
      continue;
    }

    if (
      /(?:\bcreateRoot\s*\(|\bhydrateRoot\s*\(|ReactDOM\.render\s*\(|\bcreateApp\s*\(|\bnew\s+Vue\s*\(|document\.(?:getElementById|querySelector)\s*\()/u.test(
        body,
      )
    ) {
      return true;
    }
  }
  return false;
}

const IGNORED_TEXT_TAGS = new Set(['script', 'style', 'noscript']);

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || /\s/u.test(ch);
}

function findClosingTagEnd(content: string, lower: string, tagName: string, from: number): { closeStart: number; closeEnd: number } | undefined {
  const needle = `</${tagName}`;
  let cursor = from;
  while (cursor < lower.length) {
    const idx = lower.indexOf(needle, cursor);
    if (idx === -1) return undefined;
    const after = lower[idx + needle.length];
    if (isTagNameBoundary(after)) {
      const gt = content.indexOf('>', idx + needle.length);
      return gt === -1 ? { closeStart: idx, closeEnd: content.length } : { closeStart: idx, closeEnd: gt + 1 };
    }
    cursor = idx + needle.length;
  }
  return undefined;
}

function extractHtmlElementBlocks(content: string, tagName: string): Array<{ attributes: string; body: string }> {
  const lower = content.toLowerCase();
  const openNeedle = `<${tagName}`;
  const blocks: Array<{ attributes: string; body: string }> = [];
  let pos = 0;
  while (pos < lower.length) {
    const openIdx = lower.indexOf(openNeedle, pos);
    if (openIdx === -1) break;
    if (!isTagNameBoundary(lower[openIdx + openNeedle.length])) {
      pos = openIdx + openNeedle.length;
      continue;
    }
    const gt = content.indexOf('>', openIdx + openNeedle.length);
    if (gt === -1) break;
    const attributes = content.slice(openIdx + openNeedle.length, gt);
    if (attributes.trimEnd().endsWith('/')) {
      blocks.push({ attributes, body: '' });
      pos = gt + 1;
      continue;
    }
    const close = findClosingTagEnd(content, lower, tagName, gt + 1);
    if (!close) break;
    blocks.push({ attributes, body: content.slice(gt + 1, close.closeStart) });
    pos = close.closeEnd;
  }
  return blocks;
}

function extractPlainTextFromHtml(content: string): string {
  const lower = content.toLowerCase();
  let out = '';
  let i = 0;
  while (i < content.length) {
    const lt = content.indexOf('<', i);
    if (lt === -1) {
      out += content.slice(i);
      break;
    }
    if (lt > i) out += content.slice(i, lt);
    if (lower.startsWith('<!--', lt)) {
      const commentEnd = content.indexOf('-->', lt + 4);
      out += ' ';
      i = commentEnd === -1 ? content.length : commentEnd + 3;
      continue;
    }
    let nameStart = lt + 1;
    if (lower[nameStart] === '/') nameStart += 1;
    let nameEnd = nameStart;
    while (nameEnd < lower.length && ((lower.charCodeAt(nameEnd) >= 97 && lower.charCodeAt(nameEnd) <= 122) || (lower.charCodeAt(nameEnd) >= 48 && lower.charCodeAt(nameEnd) <= 57))) {
      nameEnd += 1;
    }
    const tagName = lower[lt + 1] !== '/' ? lower.slice(nameStart, nameEnd) : '';
    const gt = content.indexOf('>', lt + 1);
    if (gt === -1) break;
    out += ' ';
    if (IGNORED_TEXT_TAGS.has(tagName) && isTagNameBoundary(lower[nameEnd])) {
      const selfClosing = content.slice(lt + 1, gt).trimEnd().endsWith('/');
      if (!selfClosing) {
        const close = findClosingTagEnd(content, lower, tagName, gt + 1);
        i = close ? close.closeEnd : content.length;
        continue;
      }
    }
    i = gt + 1;
  }
  return out;
}

function isEffectivelyEmptyHtml(content: string): boolean {
  return (
    extractPlainTextFromHtml(content)
      .replace(/&nbsp;|&#160;|&#x0*a0;/giu, '')
      .replace(/\s+/gu, '') === ''
  );
}

function visibleText(content: string): string {
  return extractPlainTextFromHtml(content).replace(/\s+/gu, ' ').trim();
}

function createScopedAbortSignal(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (upstream?.aborted) abort();
  upstream?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      upstream?.removeEventListener('abort', abort);
    },
  };
}

function normalizeHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function isTextLikeContentType(contentType: string | undefined): boolean {
  if (!contentType) return true;
  return TEXT_CONTENT_TYPE_PATTERNS.some((pattern) => pattern.test(contentType));
}

async function readLimitedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!res.body) return { text: '', bytes: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        await cancelResponseReader(reader);
        break;
      }
      const next = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(next);
      bytes += next.byteLength;
      if (value.byteLength > remaining) {
        truncated = true;
        await cancelResponseReader(reader);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(concatChunks(chunks, bytes));
  return { text, bytes, truncated };
}

async function cancelResponseReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Keep the bounded content even if the response cannot be cancelled.
  }
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function failure(
  message: string,
  options: {
    res?: Response;
    contentType?: string;
    retrievalOutcome?: LocalWebFetchRetrievalOutcome;
    retryAfter?: string;
  },
): {
  content?: string;
  status?: number;
  statusText?: string;
  finalUrl?: string;
  contentType?: string;
  retryAfter?: string;
  retrievalOutcome: LocalWebFetchRetrievalOutcome;
  base_resp: { status_code: number; status_msg: string };
} {
  const { res, contentType, retrievalOutcome = 'network_error', retryAfter } = options;
  return {
    content: message,
    ...(res
      ? {
          status: res.status,
          statusText: res.statusText,
          finalUrl: res.url,
        }
      : {}),
    ...(contentType ? { contentType } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    retrievalOutcome,
    base_resp: { status_code: res?.status || 1, status_msg: message },
  };
}
