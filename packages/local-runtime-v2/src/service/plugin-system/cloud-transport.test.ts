import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountOnHoldToolText } from '@mavis/agent-tools/desktop';

import { AccountHoldService } from '../account-hold/account-hold.service.js';
import { PluginSystemCloudTransport, PluginSystemCloudTransportError } from './cloud-transport.js';
import { writeFileChunkFully } from './file-chunk-writer.js';
import { PLUGIN_PACKAGE_V1_LIMITS } from './plugin/package/package-contract.js';

// The transport is shared by the Plugin registry and Connector app clients.
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('writeFileChunkFully', () => {
  it('retries short file writes until the complete download chunk is persisted', async () => {
    const persisted: number[] = [];
    const writer = {
      write: vi.fn(async (buffer: Uint8Array, offset: number, length: number, _position: null) => {
        const bytesWritten = Math.min(2, length);
        persisted.push(...buffer.subarray(offset, offset + bytesWritten));
        return { bytesWritten };
      }),
    };

    await writeFileChunkFully(writer, new TextEncoder().encode('plugin'), downloadWriteError);

    expect(new TextDecoder().decode(Uint8Array.from(persisted))).toBe('plugin');
    expect(writer.write.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [0, 6],
      [2, 4],
      [4, 2],
    ]);
  });

  it('fails closed when a file write makes no progress', async () => {
    const writer = {
      write: vi.fn(async () => ({ bytesWritten: 0 })),
    };

    await expect(
      writeFileChunkFully(writer, new Uint8Array([1]), downloadWriteError),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_WRITE_FAILED' });
  });
});

function downloadWriteError(): PluginSystemCloudTransportError {
  return new PluginSystemCloudTransportError(
    'DOWNLOAD_WRITE_FAILED',
    'Plugin package download could not be written completely',
  );
}

describe('PluginSystemCloudTransport admission credential', () => {
  it('uses an explicit admission credential without re-reading the live identity', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => ({ accessToken: 'token-b', realUserID: 'bob' }),
      nowMs: () => 1_700_000_000_123,
    });

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/connectors/tools/call',
      auth: 'required',
      authContext: { accessToken: 'token-a', realUserID: 'alice' },
      body: { provider: 'drive' },
    });

    const firstCall = fetchImpl.mock.calls[0];
    if (!firstCall) throw new Error('Cloud transport did not dispatch');
    const [url, init] = firstCall;
    expect(String(url)).toContain('user_id=alice');
    expect(String(url)).not.toContain('user_id=bob');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-a');
    expect(new Headers(init?.headers).has('token')).toBe(false);
    expect(init?.body).toBe('{"provider":"drive","common_param":{"user_id":"alice"}}');
  });
});

describe('PluginSystemCloudTransport dispatch boundary', () => {
  it('does not mark dispatch when authentication preflight rejects before fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const onDispatch = vi.fn();
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({
        method: 'POST',
        path: '/minimax-cloud/api/v1/connectors/tools/call',
        auth: 'required',
        onDispatch,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('does not mark dispatch when fetch throws synchronously', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => {
      throw new Error('sync fetch setup failed');
    });
    const onDispatch = vi.fn();
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({
        method: 'POST',
        path: '/minimax-cloud/api/v1/connectors/tools/call',
        auth: 'none',
        onDispatch,
      }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onDispatch).not.toHaveBeenCalled();
  });

  it('marks dispatch once after fetch returns its response promise', async () => {
    const events: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(() => {
      events.push('fetch');
      return Promise.resolve(Response.json({ base_resp: { status_code: 0 } }));
    });
    const onDispatch = vi.fn(() => events.push('dispatch'));
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/connectors/tools/call',
      auth: 'none',
      onDispatch,
    });

    expect(events).toEqual(['fetch', 'dispatch']);
    expect(onDispatch).toHaveBeenCalledOnce();
  });
});

describe('PluginSystemCloudTransport language parameters', () => {
  it('reads the current UI language on each marketplace request without switching deployment', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });
    for (const [region, locale, expected] of [
      ['en', 'zh', 'zh'],
      ['en', 'en', 'en'],
      ['en', 'ru', 'ru'],
      ['en', 'de', 'de'],
      ['en', 'es', 'es'],
      ['en', 'pt-BR', 'pt-BR'],
      ['en', undefined, 'en'],
      ['cn', 'en', 'en'],
      ['cn', 'ru', 'zh'],
      ['cn', undefined, 'zh'],
    ] as const) {
      vi.stubEnv('MAVIS_REGION', region);
      vi.stubEnv('MAVIS_ELECTRON_LOCALE', locale);
      for (const path of ['/marketplace/plugins', '/marketplace/plugins/notes']) {
        await transport.request({
          method: 'GET',
          path: `/minimax-cloud/api/v1${path}`,
          auth: 'optional',
        });
        const params = new URL(String(fetchImpl.mock.lastCall?.[0])).searchParams;
        expect(params.getAll('lang')).toEqual([expected]);
        expect(params.getAll('sys_language')).toEqual([expected]);
        expect(params.get('region')).toBe(region);
      }
    }
  });

  it('keeps the legacy system language outside the marketplace catalog', async () => {
    vi.stubEnv('MAVIS_REGION', 'en');
    vi.stubEnv('MAVIS_ELECTRON_LOCALE', 'ru');
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({}));
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
    });
    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/plugins/installed',
      auth: 'none',
    });
    const params = new URL(String(fetchImpl.mock.lastCall?.[0])).searchParams;
    expect(params.get('lang')).toBe('ru');
    expect(params.get('sys_language')).toBe('en');
  });
});

describe('PluginSystemCloudTransport', () => {
  it('signs anonymous and authenticated requests from the live trusted identity', async () => {
    let identity: { accessToken?: string; realUserID?: string } | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => identity,
      appVersion: '2.3.4',
      previewSecret: 'preview',
      lane: 'blue',
      nowMs: () => 1_700_000_000_123,
    });

    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      query: { keyword: 'notes' },
      auth: 'optional',
    });
    const anonymous = fetchImpl.mock.calls[0];
    expect(String(anonymous?.[0])).toContain('keyword=notes');
    expect(String(anonymous?.[0])).not.toContain('user_id=');
    expect(new Headers(anonymous?.[1]?.headers).has('token')).toBe(false);
    expect(new Headers(anonymous?.[1]?.headers).has('authorization')).toBe(false);

    identity = { accessToken: 'token-new', realUserID: '42' };
    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      auth: 'none',
    });
    const forcedAnonymous = fetchImpl.mock.calls[1];
    expect(String(forcedAnonymous?.[0])).not.toContain('user_id=');
    expect(new Headers(forcedAnonymous?.[1]?.headers).has('token')).toBe(false);
    expect(new Headers(forcedAnonymous?.[1]?.headers).has('authorization')).toBe(false);

    await transport.request({
      method: 'GET',
      path: '/minimax-cloud/api/v1/marketplace/plugins',
      auth: 'optional',
    });
    const optionallyAuthenticated = fetchImpl.mock.calls[2];
    expect(String(optionallyAuthenticated?.[0])).toContain('user_id=42');
    expect(new Headers(optionallyAuthenticated?.[1]?.headers).get('authorization')).toBe(
      'Bearer token-new',
    );
    expect(new Headers(optionallyAuthenticated?.[1]?.headers).has('token')).toBe(false);

    await transport.request({
      method: 'POST',
      path: '/minimax-cloud/api/v1/plugins/notes/enable',
      body: { action: 'enable', common_param: { user_id: 'forged' } },
      auth: 'required',
    });
    const authenticated = fetchImpl.mock.calls[3];
    const headers = new Headers(authenticated?.[1]?.headers);
    expect(String(authenticated?.[0])).toContain('user_id=42');
    expect(authenticated?.[1]?.body).toBe('{"action":"enable","common_param":{"user_id":"42"}}');
    expect(headers.get('authorization')).toBe('Bearer token-new');
    expect(headers.has('token')).toBe(false);
    expect(headers.get('yy')).toMatch(/^[0-9a-f]{32}$/u);
    expect(headers.get('x-signature')).toMatch(/^[0-9a-f]{32}$/u);
    expect(headers.get('X-Minimax-Agent-Preview-Secret')).toBe('preview');
    expect(headers.get('bedrock-lane')).toBe('blue');
  });

  it('fails closed for missing auth and response errors without exposing response text', async () => {
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 7 } })),
      authContextGetter: () => undefined,
    });

    await expect(
      transport.request({ method: 'GET', path: '/private', auth: 'required' }),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(
      transport.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'BUSINESS_ERROR' });

    const broken = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => new Response('secret', { status: 503 })),
      authContextGetter: () => undefined,
    });
    await expect(
      broken.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 });
  });

  it('normalizes network, payload, path, and download failures to stable errors', async () => {
    const network = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example/',
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new Error('private network detail');
      }),
      authContextGetter: () => ({ accessToken: 'partial' }),
      timeoutMs: 1,
    });
    await expect(
      network.request({ method: 'GET', path: '/public', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    await expect(network.downloadToFile('not-a-url', '/tmp/unused')).rejects.toMatchObject({
      code: 'DOWNLOAD_URL_INVALID',
    });
    await expect(
      network.downloadToFile('https://oss.example/package.zip', '/tmp/unused'),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });

    const responses = [
      new Response('not-json'),
      Response.json([]),
      Response.json({ baseResp: {} }),
    ];
    const malformed = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => responses.shift() ?? Response.json({})),
      authContextGetter: () => undefined,
    });
    await expect(
      malformed.request({ method: 'GET', path: '/invalid-json', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    await expect(
      malformed.request({ method: 'GET', path: '/invalid-record', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'RESPONSE_INVALID' });
    await expect(
      malformed.request({ method: 'POST', path: '/no-status', auth: 'optional' }),
    ).resolves.toEqual({ baseResp: {} });
    await expect(
      malformed.request({ method: 'GET', path: 'relative', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'PATH_INVALID' });
    await expect(
      malformed.request({ method: 'GET', path: '/https://invalid', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'PATH_INVALID' });
  });

  it('distinguishes caller cancellation from the bounded request timeout', async () => {
    const waitingFetch = vi.fn<typeof fetch>(async (_url, init) => {
      init?.signal?.throwIfAborted();
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      throw new Error('unreachable');
    });
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: waitingFetch,
      authContextGetter: () => undefined,
      timeoutMs: 5,
    });

    await expect(
      transport.request({ method: 'GET', path: '/slow', auth: 'optional' }),
    ).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      transport.request({
        method: 'GET',
        path: '/cancelled',
        auth: 'optional',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  });

  it('streams a bounded HTTPS package to an exclusive regular file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-cloud-transport-'));
    roots.push(root);
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(Buffer.from('plugin-bytes'))),
      authContextGetter: () => undefined,
    });
    const target = join(root, 'package.zip');

    await transport.downloadToFile('https://oss.example/package.zip', target);
    await expect(readFile(target, 'utf8')).resolves.toBe('plugin-bytes');
    await transport.downloadToFile('http://localhost/package.zip', join(root, 'local.zip'));
    await expect(
      transport.downloadToFile('http://oss.example/package.zip', join(root, 'bad.zip')),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_URL_INVALID' });

    const tooLarge = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(Buffer.from('x'), {
            headers: { 'content-length': String(1024 * 1024 * 1024) },
          }),
      ),
      authContextGetter: () => undefined,
    });
    await expect(
      tooLarge.downloadToFile('https://oss.example/large.zip', join(root, 'large.zip')),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
  });

  it('rejects invalid base URLs at construction', () => {
    expect(
      () =>
        new PluginSystemCloudTransport({
          baseUrl: '/relative',
          fetchImpl: vi.fn<typeof fetch>(),
          authContextGetter: () => undefined,
        }),
    ).toThrow(PluginSystemCloudTransportError);
  });
});

describe('PluginSystemCloudTransport download bound', () => {
  it('bounds a download by the package contract unless the caller passes its own bound', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-cloud-transport-'));
    roots.push(root);
    const declared = PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes + 1;
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl: vi.fn<typeof fetch>(async (input) =>
        String(input).endsWith('/declared.zip')
          ? new Response(Buffer.from('x'), { headers: { 'content-length': String(declared) } })
          : new Response(Buffer.from('plugin-bytes')),
      ),
      authContextGetter: () => undefined,
    });

    // Announced size: over the default, inside a bound the caller passes.
    await expect(
      transport.downloadToFile('https://oss.example/declared.zip', join(root, 'default.zip')),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
    await transport.downloadToFile(
      'https://oss.example/declared.zip',
      join(root, 'wider.zip'),
      undefined,
      declared,
    );
    await expect(readFile(join(root, 'wider.zip'), 'utf8')).resolves.toBe('x');

    // No announced size: the bytes actually received are counted against the same bound.
    await expect(
      transport.downloadToFile(
        'https://oss.example/stream.zip',
        join(root, 'stream.zip'),
        undefined,
        4,
      ),
    ).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
  });
});

describe('PluginSystemCloudTransport download time', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A download that announces `announcedBytes` and delivers its body when `finish` is called. */
  function slowDownload(announcedBytes: number) {
    let finish: () => void = () => undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          finish = () => {
            controller.enqueue(Buffer.from('plugin-bytes'));
            controller.close();
          };
          // A real response body fails with the abort reason when its request is aborted.
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { headers: { 'content-length': String(announcedBytes) } });
    });
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
      downloadTimeoutMs: 1_000,
    });
    return { transport, finish: () => finish() };
  }

  it('keeps the download timeout for an archive within the package contract limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-cloud-transport-'));
    roots.push(root);
    vi.useFakeTimers();
    const { transport } = slowDownload(PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes);

    const download = transport.downloadToFile(
      'https://oss.example/package.zip',
      join(root, 'package.zip'),
      undefined,
      4 * PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes,
    );
    const failure = expect(download).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(1_001);
    await failure;
  });

  it('gives a larger announced archive time in proportion to its size', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-cloud-transport-'));
    roots.push(root);
    vi.useFakeTimers();
    const bytes = 4 * PLUGIN_PACKAGE_V1_LIMITS.maxArchiveBytes;
    const { transport, finish } = slowDownload(bytes);
    const target = join(root, 'package.zip');

    const download = transport.downloadToFile(
      'https://oss.example/package.zip',
      target,
      undefined,
      bytes,
    );
    // Past the base timeout, inside four times it.
    await vi.advanceTimersByTimeAsync(3_500);
    finish();
    await download;
    vi.useRealTimers();
    await expect(readFile(target, 'utf8')).resolves.toBe('plugin-bytes');

    vi.useFakeTimers();
    const late = slowDownload(bytes);
    const expired = late.transport.downloadToFile(
      'https://oss.example/package.zip',
      join(root, 'late.zip'),
      undefined,
      bytes,
    );
    const failure = expect(expired).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(4_001);
    await failure;
  });
});

describe('PluginSystemCloudTransport lane', () => {
  it('reads a live lane on every request and sends no lane headers once it is cleared', async () => {
    let lane: string | undefined = 'model-access';
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ base_resp: { status_code: 0 } }),
    );
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => undefined,
      lane: 'startup-lane',
      laneGetter: () => lane,
    });
    const send = () => transport.request({ method: 'GET', path: '/public', auth: 'none' });
    const headersOf = (index: number) => new Headers(fetchImpl.mock.calls[index]?.[1]?.headers);

    await send();
    lane = 'other-lane';
    await send();
    lane = undefined;
    await send();

    expect(headersOf(0).get('bedrock-lane')).toBe('model-access');
    expect(headersOf(1).get('bedrock-lane')).toBe('other-lane');
    expect(headersOf(2).has('bedrock-lane')).toBe(false);
    expect(headersOf(2).has('lane')).toBe(false);
  });

  it('refreshes expired host auth and retries once on a 401 response', async () => {
    let token = 'expired-plugin-token';
    const authContextInvalidator = vi.fn(async (rejected?: string) => {
      if (rejected === 'expired-plugin-token') token = 'fresh-plugin-token';
    });
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer expired-plugin-token') {
        return new Response('Unauthorized', { status: 401 });
      }
      return Response.json({ base_resp: { status_code: 0 }, items: ['ok'] });
    });
    const transport = new PluginSystemCloudTransport({
      baseUrl: 'https://agent.example',
      fetchImpl,
      authContextGetter: () => ({
        accessToken: token,
        realUserID: 'user-1',
        loginEpoch: 'epoch-1',
      }),
      authContextInvalidator,
    });

    await expect(
      transport.request({ method: 'GET', path: '/plugins', auth: 'required' }),
    ).resolves.toMatchObject({ items: ['ok'] });
    expect(authContextInvalidator).toHaveBeenCalledWith('expired-plugin-token', 'epoch-1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

const END_AT = 1_800_000_000_000;
const HOLD = { accessToken: 'token', realUserID: 'user-1', accountHold: { endAt: END_AT } };
const SIGNED_IN = { accessToken: 'token', realUserID: 'user-1' };

function holdTransport(
  auth: Record<string, unknown>,
  fetchImpl: ReturnType<typeof vi.fn>,
  accountHoldReporter?: (body: unknown) => void,
) {
  return new PluginSystemCloudTransport({
    baseUrl: 'https://cloud.test',
    fetchImpl: fetchImpl as never,
    authContextGetter: () => auth as never,
    ...(accountHoldReporter ? { accountHoldReporter } : {}),
  });
}

function okFetch(body: unknown = { base_resp: { status_code: 0 } }) {
  return vi.fn(
    async () => ({ ok: true, status: 200, json: async () => body }) as unknown as Response,
  );
}

const WRITE_REQUESTS = [
  { method: 'POST', path: '/minimax-cloud/api/v1/plugins/demo/install', auth: 'required' },
  { method: 'POST', path: '/minimax-cloud/api/v1/plugins/demo/enable', auth: 'required' },
  { method: 'POST', path: '/minimax-cloud/api/v1/plugins/demo/disable', auth: 'required' },
  { method: 'POST', path: '/minimax-cloud/api/v1/plugins/demo/uninstall', auth: 'required' },
  {
    method: 'POST',
    path: '/minimax-cloud/api/v1/plugins/demo/versions/1.0.0/download-authorization',
    auth: 'required',
  },
  { method: 'POST', path: '/minimax-cloud/api/v1/connectors/tools/call', auth: 'required' },
] as const;

const READ_REQUESTS = [
  { method: 'GET', path: '/minimax-cloud/api/v1/marketplace/plugins', auth: 'optional' },
  { method: 'GET', path: '/minimax-cloud/api/v1/plugins/installed', auth: 'required' },
  { method: 'GET', path: '/minimax-cloud/api/v1/plugins/enabled', auth: 'required' },
  { method: 'GET', path: '/minimax-cloud/api/v1/plugins/full-state', auth: 'required' },
] as const;

describe('PluginSystemCloudTransport account hold', () => {
  it('refuses all six intercepted request classes before dispatch', async () => {
    const fetchImpl = okFetch();
    const client = holdTransport(HOLD, fetchImpl);

    for (const request of WRITE_REQUESTS) {
      await expect(client.request({ ...request, body: {} })).rejects.toMatchObject({
        name: 'PluginSystemCloudTransportError',
        code: 'ACCOUNT_ON_HOLD',
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps every marketplace and installed-state read working', async () => {
    const fetchImpl = okFetch();
    const client = holdTransport(HOLD, fetchImpl);

    for (const request of READ_REQUESTS) {
      await expect(client.request({ ...request })).resolves.toBeDefined();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(READ_REQUESTS.length);
  });

  it('refuses a permanent hold with the permanent text', async () => {
    const fetchImpl = okFetch();
    const client = holdTransport(
      {
        accessToken: 'token',
        realUserID: 'user-1',
        accountHold: { endAt: Number.MAX_SAFE_INTEGER, permanent: true },
      },
      fetchImpl,
    );

    const error = await client
      .request({ ...WRITE_REQUESTS[0], body: {} })
      .catch((caught: unknown) => caught);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(error).toMatchObject({
      name: 'PluginSystemCloudTransportError',
      code: 'ACCOUNT_ON_HOLD',
      message:
        'ACCOUNT_ON_HOLD: This MiniMax Code account has been permanently suspended. Tools are unavailable. Do not retry. Tell the user.',
    });
  });

  it('changes nothing without a hold marker', async () => {
    const fetchImpl = okFetch();
    await holdTransport(SIGNED_IN, fetchImpl).request({ ...WRITE_REQUESTS[0], body: {} });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('hands the raw body to the account-hold service and refuses the request', async () => {
    const reported: unknown[] = [];
    const body = { errorCode: 40321, account_hold: { start_at: 1, end_at: END_AT } };
    const client = holdTransport(SIGNED_IN, okFetch(body), (value) => reported.push(value));

    // 服务端兜底：本地标记过期时请求已经发出去了，读请求也要按封控拒绝，
    // 否则出口会把它当成一次成功的读。
    await expect(client.request({ ...READ_REQUESTS[1] })).rejects.toMatchObject({
      code: 'ACCOUNT_ON_HOLD',
    });
    expect(reported).toEqual([body]);
  });
});

const HOLD_END_AT = Date.now() + 30 * 24 * 60 * 60 * 1000;
const HOLD_START_AT = HOLD_END_AT - 30 * 24 * 60 * 60 * 1000;

/** 服务端兜底时 archon_biz 的真实包体。 */
const SERVER_HOLD_BODY = {
  account_hold: { code: 'account_on_hold', start_at: HOLD_START_AT, end_at: HOLD_END_AT },
  base_resp: { status_code: 1400011471, status_msg: '账号当前处于封控期，暂时无法使用该功能。' },
  error: '账号当前处于封控期，暂时无法使用该功能。',
  errorCode: 40321,
};

function transportWith(body: unknown, init?: { ok?: boolean; status?: number }) {
  const reported: unknown[] = [];
  const client = new PluginSystemCloudTransport({
    baseUrl: 'https://cloud.test',
    fetchImpl: (async () =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'content-type': 'application/json' },
      })) as never,
    authContextGetter: () => ({ accessToken: 'token', realUserID: 'user-1' }) as never,
    accountHoldReporter: (value) => reported.push(value),
  });
  return { client, reported };
}

const WRITE_REQUEST = {
  method: 'POST' as const,
  path: '/minimax-cloud/api/v1/plugins/self-drive-route-planner/install',
  auth: 'required' as const,
  body: {},
};

describe('PluginSystemCloudTransport server-side account hold', () => {
  it('raises ACCOUNT_ON_HOLD with the server end time on an HTTP 200 rejection', async () => {
    const { client, reported } = transportWith(SERVER_HOLD_BODY);

    const error = await client.request(WRITE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: 'PluginSystemCloudTransportError',
      code: 'ACCOUNT_ON_HOLD',
      message: accountOnHoldToolText(HOLD_END_AT),
    });
    // 被动上报也要触发，本地才知道自己被封控了。
    expect(reported).toEqual([SERVER_HOLD_BODY]);
  });

  it('recognises a wide-only shape (error_code) and records the local marker', async () => {
    // 上报走 lr2 的 readAccountHoldFromResponseBody，出口走 agent-tools 的
    // isAccountOnHoldPayload；收敛成一份之后两边对同一个包体结论一致。
    const accountHold = new AccountHoldService({
      authContextGetter: () => ({ accessToken: 'token', realUserID: 'user-1' }),
      queryStatus: async () => undefined,
      // Fix clock before HOLD_END_AT so currentHold() does not depend on wall-clock date.
      now: () => HOLD_END_AT - 60_000,
    });
    const body = {
      error_code: 40321,
      account_hold: { code: 'account_on_hold', end_at: HOLD_END_AT },
    };
    const client = new PluginSystemCloudTransport({
      baseUrl: 'https://cloud.test',
      fetchImpl: (async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as never,
      authContextGetter: () => ({ accessToken: 'token', realUserID: 'user-1' }) as never,
      accountHoldReporter: (value) => {
        accountHold.reportFromResponseBody(value);
      },
    });

    const error = await client.request(WRITE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'ACCOUNT_ON_HOLD',
      message: accountOnHoldToolText(HOLD_END_AT),
    });
    // 本地标记也刷新了：下一次请求不会白发一次再被拒。
    expect(accountHold.currentHold()).toEqual({ endAt: HOLD_END_AT });
  });

  it('raises ACCOUNT_ON_HOLD on a non-2xx rejection carrying 40321', async () => {
    const { client } = transportWith(
      { errorCode: 40321, account_hold: { code: 'account_on_hold', end_at: HOLD_END_AT } },
      { ok: false, status: 400 },
    );

    const error = await client.request(WRITE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'ACCOUNT_ON_HOLD',
      message: accountOnHoldToolText(HOLD_END_AT),
    });
  });

  it('keeps an ordinary business rejection as BUSINESS_ERROR', async () => {
    const { client } = transportWith({ base_resp: { status_code: 1234, status_msg: 'nope' } });

    const error = await client.request(WRITE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'BUSINESS_ERROR' });
  });
});
