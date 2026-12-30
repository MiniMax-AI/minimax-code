import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createLocalAuthFixture } from '../../../oauth-core/test/helpers/local-auth.js';
import { McodeAuthApplication } from '../../src/auth/application.js';
import { formatAccountHoldNotice } from '../../src/auth/account-hold-notice.js';
import { runTuiLogin, runTuiLogout } from '../../src/cli/auth-command.js';

describe('Minimax Code auth commands', () => {
  it.each([true, false])('returns after dispatching browser logout (%s)', async (openBrowser) => {
    const writeError = vi.fn();
    const logoutUrl =
      'https://code.minimax.cn/auth/logout?logout_redirect_uri=https%3A%2F%2Fcode.minimax.cn';
    const logout = vi.fn(async () => ({
      state: 'signed-out' as const,
      message: 'Signed out of MiniMax.',
      logoutUrl,
    }));
    const openExternalTarget = vi.fn(() => {
      expect(logout).toHaveBeenCalledOnce();
      expect(writeError).toHaveBeenCalledWith(expect.stringContaining(logoutUrl));
      return new Promise<void>(() => {});
    });

    await expect(
      runTuiLogout({
        createApplication: () => ({ login: vi.fn(), logout, readAccountHoldNotice: vi.fn() }),
        writeError,
        openBrowser,
        openExternalTarget,
      }),
    ).resolves.toBe('Signed out of MiniMax.');

    expect(logout).toHaveBeenCalledOnce();
    expect(writeError).toHaveBeenCalledWith(`Finish signing out in your browser:\n${logoutUrl}\n`);
    if (openBrowser) expect(openExternalTarget).toHaveBeenCalledWith(logoutUrl);
    else expect(openExternalTarget).not.toHaveBeenCalled();
  });

  it.each(['reject', 'throw'] as const)(
    'keeps logout successful when browser startup fails by %s',
    async (failure) => {
      const writeError = vi.fn();
      const logoutUrl =
        'https://code.minimax.cn/auth/logout?logout_redirect_uri=https%3A%2F%2Fcode.minimax.cn';
      const logout = vi.fn(async () => ({
        state: 'signed-out' as const,
        message: 'Signed out of MiniMax.',
        logoutUrl,
      }));

      await expect(
        runTuiLogout({
          createApplication: () => ({ login: vi.fn(), logout, readAccountHoldNotice: vi.fn() }),
          writeError,
          openExternalTarget: () => {
            const error = new Error('no desktop session');
            if (failure === 'throw') throw error;
            return Promise.reject(error);
          },
        }),
      ).resolves.toBe('Signed out of MiniMax.');

      expect(writeError).toHaveBeenCalledWith(expect.stringContaining(logoutUrl));
      expect(writeError).toHaveBeenLastCalledWith(
        "Couldn't open the default browser. Open the sign-out URL above manually.\n",
      );
    },
  );

  it('creates the logout application for the explicitly selected region', async () => {
    const logout = vi.fn(async () => ({
      state: 'signed-out' as const,
      message: 'Signed out of MiniMax Global.',
    }));
    const createApplication = vi.fn(() => ({ login: vi.fn(), logout, readAccountHoldNotice: vi.fn() }));

    await runTuiLogout({ region: 'en', createApplication });

    expect(createApplication).toHaveBeenCalledWith('en');
    expect(logout).toHaveBeenCalledOnce();
  });

  it('signs out of the same Global profile used by default login', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'mcode-global-login-'));
    vi.stubEnv('MAVIS_REGION', 'en');
    vi.stubEnv('MAVIS_BUILD_ENV', 'test');
    const http = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          user_code: 'LOCAL-CODE',
          verification_uri: 'https://example.test/verify',
          expired_in: Date.now() + 300_000,
          interval: 1_000,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'test-only',
          refresh_token: 'test-refresh',
          token_type: 'Bearer',
          scope: 'agent.default',
          expires_in: 3_600,
        }),
      )
      .mockResolvedValueOnce(Response.json({ status: 'on_hold' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const options = {
      prepareDataDir: async () => dataDir,
      openBrowser: false,
      writeError: () => {},
    };
    try {
      await expect(runTuiLogin({ ...options, accountHoldCheck: {} })).resolves.toContain(
        'https://matrix-overseas-test.example.invalid/account/appeal',
      );
      await expect(runTuiLogout({ ...options, region: 'cn' })).resolves.toContain(
        'Already signed out',
      );
      await expect(runTuiLogout(options)).resolves.toContain('Signed out of MiniMax Global');
      expect(String(http.mock.calls.at(-1)?.[0])).toBe(
        'https://account-overseas-test.example.invalid/oauth2/revoke',
      );
      await expect(runTuiLogout(options)).resolves.toContain('Already signed out');
    } finally {
      http.mockRestore();
      vi.unstubAllEnvs();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('checks once after login and prints the appeal URL only for a confirmed hold', async () => {
    // A missing lane or treating a failed status read as a hold would warn the wrong users.
    const fixture = await createLocalAuthFixture();
    const scope = { region: 'cn', buildEnv: 'test' } as const;
    const application = new McodeAuthApplication({
      dataDir: fixture.dataDir, ...scope, sharedAuthCore: fixture.createCore(),
    });
    const fetchStatus = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ status: 'on_hold', base_resp: { status_code: 0 } }))
      .mockResolvedValueOnce(Response.json({ status: 'normal' }))
      .mockResolvedValueOnce(Response.json({ status: 'on_hold', base_resp: { status_code: 1 } }))
      .mockRejectedValueOnce(new Error('offline'));
    const login = () => runTuiLogin({
      createApplication: () => application,
      accountHoldCheck: { lane: 'account-hold' }, openBrowser: false, writeError: () => {},
    });
    try {
      const held = await login();
      expect(held).toBe(`Signed in with MiniMax.\n${formatAccountHoldNotice(scope)}`);
      expect(held).toContain('https://matrix-test.example.invalid/account/appeal');
      expect(fetchStatus).toHaveBeenCalledOnce();
      const [url, init] = fetchStatus.mock.calls[0]!;
      expect(String(url)).toBe('https://matrix-test.example.invalid/minimax-cloud/api/v1/user/account-hold');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-access-1');
      expect(new Headers(init?.headers).get('bedrock-lane')).toBe('account-hold');
      await expect(login()).resolves.toBe('Already signed in with MiniMax.');
      await expect(login()).resolves.toBe('Already signed in with MiniMax.');
      await expect(login()).resolves.toBe('Already signed in with MiniMax.');
      expect(fetchStatus).toHaveBeenCalledTimes(4);
      expect(formatAccountHoldNotice({ region: 'en', buildEnv: 'prod' }, 'zh-CN'))
        .toBe('您的账号异常。请打开以下链接查看详情：\nhttps://code.minimax.io/account/appeal');
    } finally {
      fetchStatus.mockRestore();
      await fixture.cleanup();
    }
  });

  it('prints Device Flow instructions without exposing the internal device_code', async () => {
    const stderr: string[] = [];
    const openedTargets: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        verificationUriComplete:
          'https://account.example.test/device?user_code=ABCD-EFGH',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await runTuiLogin({
      region: 'en',
      createApplication: () => ({ login, logout: vi.fn(), readAccountHoldNotice: vi.fn() }),
      writeError: (value) => stderr.push(value),
      openExternalTarget: async (target) => {
        openedTargets.push(target);
      },
    });

    expect(stderr.join('')).toBe(
      'Open: https://account.example.test/device?user_code=ABCD-EFGH&client_surface=tui&download_source=mcode-internal\nCode: ABCD-EFGH\nWaiting for authorization…\n',
    );
    expect(openedTargets).toEqual([
      'https://account.example.test/device?user_code=ABCD-EFGH&client_surface=tui&download_source=mcode-internal',
    ]);
    expect(stderr.join('')).not.toContain('device-secret');
  });

  it('keeps mcode login usable without a desktop browser when explicitly disabled', async () => {
    const stderr: string[] = [];
    const openedTargets: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await runTuiLogin({
      openBrowser: false,
      createApplication: () => ({ login, logout: vi.fn(), readAccountHoldNotice: vi.fn() }),
      writeError: (value) => stderr.push(value),
      openExternalTarget: async (target) => {
        openedTargets.push(target);
      },
    });

    expect(openedTargets).toEqual([]);
    expect(stderr.join('')).toContain(
      'Open: https://account.example.test/device?client_surface=tui&download_source=mcode-internal',
    );
  });

  it('continues Device Flow when opening the default browser fails', async () => {
    const stderr: string[] = [];
    const login = vi.fn(async (onProgress) => {
      onProgress?.({
        state: 'device-authorization',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://account.example.test/device',
        expiresInSec: 300,
      });
      return { state: 'authenticated' as const, message: 'Signed in with MiniMax.' };
    });

    await expect(
      runTuiLogin({
        createApplication: () => ({ login, logout: vi.fn(), readAccountHoldNotice: vi.fn() }),
        writeError: (value) => stderr.push(value),
        openExternalTarget: async () => {
          throw new Error('no desktop session');
        },
      }),
    ).resolves.toBe('Signed in with MiniMax.');
    await vi.waitFor(() =>
      expect(stderr.join('')).toContain(
        "Couldn't open the default browser. Open the authorization URL above manually.",
      ),
    );
  });
});
