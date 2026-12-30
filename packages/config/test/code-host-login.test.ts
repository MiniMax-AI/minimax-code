import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { codeHostLogin, isPendingCodeHostLogin } from '../src/code-host-login.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'code-host-login-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('excludes CLI writes until the login exits and fences work queued on either side of the switch', async () => {
  const writer = codeHostLogin(dir, 'gitlab', 'git.example.com:8443');
  const login = codeHostLogin(dir, 'gitlab', 'GIT.example.com:8443');
  const before = writer.generation();
  const call = vi.fn(async () => 'posted');
  const during = await login.replace(async () => {
    await expect(writer.withLock(call)).rejects.toMatchObject({ code: 'ELOCKED' });
    expect(call).not.toHaveBeenCalled();
    expect(writer.generation()).not.toBe(before);
    expect(isPendingCodeHostLogin(writer.generation())).toBe(true);
    expect(codeHostLogin(dir, 'gitlab', 'git.example.com').generation()).toBe('');
    expect(codeHostLogin(dir, 'github', 'git.example.com:8443').generation()).toBe('');
    return writer.generation();
  });
  expect(writer.generation()).not.toBe(during);
  expect(isPendingCodeHostLogin(writer.generation())).toBe(false);
  await expect(writer.withLock(call)).resolves.toBe('posted');
});

it('releases after an interrupted login without re-admitting old work', async () => {
  const login = codeHostLogin(dir, 'github', 'github.com');
  const before = login.generation();
  await expect(login.replace(async () => { throw new Error('interrupted'); })).rejects.toThrow('interrupted');
  expect(login.generation()).not.toBe(before);
  expect(isPendingCodeHostLogin(login.generation())).toBe(false);
  await expect(login.withLock(async () => 'ok')).resolves.toBe('ok');
});
