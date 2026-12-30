import { expect, it, vi } from 'vitest';

import { watchTuiAccountHold } from '../../src/auth/account-hold-notice.js';

it('checks a token-only login once and drops its answer if the user signs out', async () => {
  // Profile enrichment and the hold endpoint are independent. A missing profile must not hide
  // a confirmed hold or let a late response follow the user into a different login.
  const scope = { region: 'en', buildEnv: 'test' } as const;
  let auth: { accessToken: string; loginEpoch: string } | undefined = {
    accessToken: 'first-token', loginEpoch: 'first-login',
  };
  const late = Promise.withResolvers<Response>();
  const request = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ status: 'on_hold' }))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json({ status: 'normal' }));
  const show = vi.fn();
  const notice = watchTuiAccountHold({ authContextGetter: () => auth }, scope, undefined, show);
  try {
    notice.sync();
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce());
    expect(show.mock.calls[0]?.[0]).toContain('https://matrix-overseas-test.example.invalid/account/appeal');
    expect(request).toHaveBeenCalledOnce();

    auth = { accessToken: 'second-token', loginEpoch: 'second-login' };
    notice.sync();
    expect(request).toHaveBeenCalledTimes(2);
    auth = undefined;
    notice.sync();
    auth = { accessToken: 'third-token', loginEpoch: 'third-login' };
    notice.sync();
    late.resolve(Response.json({ status: 'on_hold' }));
    // Drain parsing of both mocked HTTP responses before inspecting the output.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(request).toHaveBeenCalledTimes(3);
    expect(show).toHaveBeenCalledOnce();
  } finally {
    notice.dispose();
    request.mockRestore();
  }
});
