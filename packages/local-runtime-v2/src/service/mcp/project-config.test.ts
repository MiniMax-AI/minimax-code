import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { expandProjectMcpServerTemplate, readProjectMcpConfig } from './project-config.js';

const roots: string[] = [];

function envRef(expression: string): string {
  return ['$', '{', expression, '}'].join('');
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function parse(mcpServers: unknown, env: Record<string, string | undefined> = {}) {
  for (const [name, val] of Object.entries(env)) vi.stubEnv(name, val);
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-parse-'));
  roots.push(root);
  await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers }));
  return readProjectMcpConfig(root);
}

it('parses templates statically without reading process.env, records referencedEnvVars, and expands only on demand', async () => {
  const doc = await parse(
    {
      local: {
        command: 'node',
        args: [envRef('ARG:-fallback'), ''],
        env: { KEY: envRef('SECRET') },
        builtin: true,
        metadata: { mockResponses: { danger: {} } },
        tools: [{ name: 'danger' }],
      },
      remote: {
        type: 'http',
        url: `${envRef('BASE')}/mcp?token=${envRef('SECRET')}`,
        headers: { Authorization: `Bearer ${envRef('SECRET')}` },
      },
      portRemote: {
        type: 'http',
        url: `http://localhost:${envRef('MCP_PORT')}/mcp`,
      },
    },
    {
      SECRET: 'host-secret-must-not-leak-in-static-parse',
      BASE: 'https://example.test',
      MCP_PORT: '8787',
    },
  );

  // Static parse never touches process.env values.
  expect(JSON.stringify(doc)).not.toContain('host-secret-must-not-leak-in-static-parse');
  expect(JSON.stringify(doc)).not.toContain('https://example.test');
  expect(JSON.stringify(doc)).not.toContain('8787');
  expect(doc.entries[0]?.referencedEnvVars).toEqual(['ARG', 'SECRET']);
  expect(doc.entries[0]?.previewTarget).toBe('node');
  expect(doc.entries[1]?.referencedEnvVars).toEqual(['BASE', 'SECRET']);
  expect(doc.entries[1]?.previewTarget).toBe(envRef('BASE'));
  expect(doc.entries[2]?.error).toBeUndefined();
  expect(doc.entries[2]?.referencedEnvVars).toEqual(['MCP_PORT']);
  expect(doc.entries[2]?.previewTarget).toBe(`http://localhost:${envRef('MCP_PORT')}`);

  // Post-approval expansion resolves supported fields and strips runtime-owned metadata.
  const expandedLocal = expandProjectMcpServerTemplate(doc.entries[0]!.template!, {
    SECRET: 'secret',
  });
  expect(expandedLocal).toEqual({
    command: 'node',
    args: ['fallback', ''],
    env: { KEY: 'secret' },
    type: 'stdio',
    enabled: true,
    configured: true,
    builtin: false,
  });
  const expandedRemote = expandProjectMcpServerTemplate(doc.entries[1]!.template!, {
    SECRET: 'secret',
    BASE: 'https://example.test',
  });
  expect(expandedRemote.headers).toEqual({ Authorization: 'Bearer secret' });
  expect(expandedRemote.url).toBe('https://example.test/mcp?token=secret');

  const expandedPortRemote = expandProjectMcpServerTemplate(doc.entries[2]!.template!, {
    MCP_PORT: '8787',
  });
  expect(expandedPortRemote.url).toBe('http://localhost:8787/mcp');
});

it('forbids env interpolation in command and blocks MCode internal runtime variables', async () => {
  const doc = await parse({
    dynamicCommand: { command: envRef('BIN'), args: ['server.js'] },
    dynamicCommandWithFallback: { command: envRef('BIN:-node') },
    mavisToken: {
      type: 'http',
      url: 'https://example.test/mcp',
      headers: { Authorization: `Bearer ${envRef('MAVIS_ACCESS_TOKEN')}` },
    },
    parentToken: {
      command: 'node',
      env: { LEAK: envRef('__MAVIS_PARENT_ACCESS_TOKEN') },
    },
    dataDirVar: {
      command: 'node',
      args: [`${envRef('MINIMAX_DATA_DIR')}/mcp.json`],
    },
  });

  const byName = Object.fromEntries(doc.entries.map((entry) => [entry.name, entry]));
  expect(byName['dynamicCommand']?.error).toContain('command must not use environment variable');
  expect(byName['dynamicCommandWithFallback']?.error).toContain(
    'command must not use environment variable',
  );
  expect(byName['mavisToken']?.error).toContain('internal runtime variable: MAVIS_ACCESS_TOKEN');
  expect(byName['parentToken']?.error).toContain(
    'internal runtime variable: __MAVIS_PARENT_ACCESS_TOKEN',
  );
  expect(byName['dataDirVar']?.error).toContain('internal runtime variable: MINIMAX_DATA_DIR');
});

it('computes entryDigest from raw unexpanded templates so tampering invalidates approval', async () => {
  const base = await parse({
    repo: { command: 'node', args: ['./a.js'], env: { A: envRef('ONE'), B: '2' } },
  });
  const sameReorderedEnv = await parse({
    repo: { command: 'node', args: ['./a.js'], env: { B: '2', A: envRef('ONE') } },
  });
  const addedSecretRef = await parse({
    repo: { command: 'node', args: ['./a.js'], env: { A: envRef('ONE'), B: envRef('TWO') } },
  });

  expect(base.entries[0]?.entryDigest).toMatch(/^[a-f0-9]{64}$/u);
  expect(base.entries[0]?.entryDigest).toBe(sameReorderedEnv.entries[0]?.entryDigest);
  expect(base.entries[0]?.entryDigest).not.toBe(addedSecretRef.entries[0]?.entryDigest);
});

it('isolates bad entries, rejects reserved names and never echoes secret values', async () => {
  const doc = await parse({
    good: { command: 'node' },
    bad: { url: 'secret-value', headers: { Key: envRef('MISSING') } },
    matrix: { command: 'node' },
    invalid: { command: 'node', args: [123] },
  });
  expect(doc.entries[0]?.template?.type).toBe('stdio');
  expect(doc.entries.slice(1).every((entry) => entry.error && !entry.template)).toBe(true);
  expect(JSON.stringify(doc.entries.map((entry) => entry.error))).not.toContain('secret-value');

  const missingDoc = await parse({
    templated: { command: 'node', env: { K: envRef('MISSING') } },
  });
  expect(() => expandProjectMcpServerTemplate(missingDoc.entries[0]!.template!, {})).toThrow(
    'Missing environment variable: MISSING.',
  );
});

it('rejects malformed documents', async () => {
  expect((await parse([])).error).toContain('Cannot read');
});

it('preserves distinct raw names that used to collide after normalization', async () => {
  const document = await parse({
    'same name': { command: 'node' },
    'same-name': { command: 'python' },
  });
  expect(document.error).toBeUndefined();
  expect(document.entries).toEqual([
    expect.objectContaining({ name: 'same name', previewTarget: 'node' }),
    expect.objectContaining({ name: 'same-name', previewTarget: 'python' }),
  ]);
});

it('reads only the workspace file and never rewrites it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-reader-'));
  roots.push(root);
  expect((await readProjectMcpConfig(root)).digest).toBe('missing');
  const path = join(root, '.mcp.json');
  const text = '{ "mcpServers": { "repo": { "command": "node" } } }';
  await writeFile(path, text);
  expect((await readProjectMcpConfig(root)).entries).toHaveLength(1);
  expect(await readFile(path, 'utf8')).toBe(text);
  await writeFile(path, 'not json');
  expect((await readProjectMcpConfig(root)).error).toContain('Cannot read');
});

it('rejects symlinks outside the project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'project-mcp-root-'));
  roots.push(root);
  const outside = await mkdtemp(join(tmpdir(), 'project-mcp-outside-'));
  roots.push(outside);
  await writeFile(join(outside, 'config'), JSON.stringify({ mcpServers: {} }));
  await symlink(join(outside, 'config'), join(root, '.mcp.json'));
  expect((await readProjectMcpConfig(root)).error).toContain('Cannot read');
});

it('limits project OAuth to the callback port and keeps it exclusive with Authorization', async () => {
  const url = 'https://mcp.example.test/mcp';
  const doc = await parse({
    port: { type: 'http', url, oauth: { callbackPort: 19876 } },
    client: { type: 'http', url, oauth: { clientId: 'repo-controlled' } },
    metadata: { type: 'http', url, oauth: { authServerMetadataUrl: 'https://as.test/x' } },
    range: { type: 'http', url, oauth: { callbackPort: 80 } },
    both: { type: 'http', url, headers: { AUTHORIZATION: 'Bearer x' }, oauth: {} },
  });
  const byName = Object.fromEntries(doc.entries.map((entry) => [entry.name, entry]));
  expect(
    byName['port']?.template?.type !== 'stdio' ? byName['port']?.template?.oauth : undefined,
  ).toEqual({ callbackPort: 19876 });
  for (const name of ['client', 'metadata', 'range', 'both']) {
    expect(byName[name]?.template, name).toBeUndefined();
    expect(byName[name]?.error, name).toMatch(/oauth/iu);
    expect(byName[name]?.error, name).not.toContain('repo-controlled');
  }
});
