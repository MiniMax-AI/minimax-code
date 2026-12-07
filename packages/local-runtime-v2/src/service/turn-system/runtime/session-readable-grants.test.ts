import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PermissionEngine,
  createToolPermissionContext,
  registerDefaultCheckers,
} from '@mavis/permission';

import {
  agentHomeGrantSource,
  assignmentSpaceGrantSource,
  emergencyFilesGrantSource,
  compactionSnapshotGrantSource,
  pluginAgentPackageGrantSource,
  pluginSkillGrantSource,
  createSessionReadableGrantResolver,
  runtimeWorkspaceGrantSource,
  sessionAttachmentGrantSource,
  toolOutputGrantSource,
  type SessionReadableGrantSource,
} from './session-readable-grants.js';

type SessionView = {
  readonly agentName?: string;
  readonly workspaceDir?: string;
  readonly parentSessionId?: string | null;
  readonly sideChatOrigin?: { readonly mainSessionId: string } | null;
};

function sessionsFrom(records: Record<string, SessionView>) {
  return async (sessionId: string) => records[sessionId];
}

describe('Session read grant resolver', () => {
  it('merges every source and drops duplicates', async () => {
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({ child: {} }),
      sources: [
        { kind: 'tool-outputs', resolve: async () => ['/data/a'] },
        { kind: 'session-attachments', resolve: async () => ['/data/a', '/data/b'] },
      ],
    });

    await expect(resolve('child')).resolves.toEqual(['/data/a', '/data/b']);
  });

  it('keeps the other grants and logs which source failed', async () => {
    const warn = vi.fn();
    const failing: SessionReadableGrantSource = {
      kind: 'session-attachments',
      resolve: async () => {
        throw new Error('asset index unavailable');
      },
    };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({}),
      sources: [failing, { kind: 'tool-outputs', resolve: async () => ['/data/tool-outputs'] }],
      logger: { warn },
    });

    await expect(resolve('s1')).resolves.toEqual(['/data/tool-outputs']);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: 's1', grant_kind: 'session-attachments' }),
      'permission.session_readable_grant_source_failed',
    );
  });

  it("grants a subagent its parents' attachments, stopping at a cycle", async () => {
    const listSessionReadablePaths = vi.fn(async () => []);
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({
        grandchild: { parentSessionId: 'child' },
        child: { parentSessionId: 'root' },
        root: { parentSessionId: 'grandchild' },
      }),
      sources: [sessionAttachmentGrantSource({ listSessionReadablePaths })],
    });

    await resolve('grandchild');

    expect(listSessionReadablePaths).toHaveBeenCalledWith(['grandchild', 'child', 'root']);
  });

  it("treats a SideChat's Main conversation as its parent for every lineage source", async () => {
    const listSessionReadablePaths = vi.fn(async () => []);
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({
        side: { sideChatOrigin: { mainSessionId: 'main' } },
        main: {},
      }),
      sources: [sessionAttachmentGrantSource({ listSessionReadablePaths })],
    });

    await resolve('side');

    // Inherited assets stay owned by Main, so the Side reads them through Main's lineage entry.
    expect(listSessionReadablePaths).toHaveBeenCalledWith(['side', 'main']);
  });

  it('keeps a deleted Main in the lineage so a promoted Side still reads what it inherited', async () => {
    const listSessionReadablePaths = vi.fn(async () => []);
    const resolve = createSessionReadableGrantResolver({
      // `main` has no record left; the asset paths it registered outlive the Session record.
      loadSession: sessionsFrom({ side: { sideChatOrigin: { mainSessionId: 'main' } } }),
      sources: [sessionAttachmentGrantSource({ listSessionReadablePaths })],
    });

    await resolve('side');

    expect(listSessionReadablePaths).toHaveBeenCalledWith(['side', 'main']);
  });
});

describe('runtime-allocated workspace grant', () => {
  const granted = (workspaceDir: string, dataDir: string, platform: NodeJS.Platform) =>
    runtimeWorkspaceGrantSource({ dataDir: () => dataDir, platform }).resolve({
      sessionId: 's1',
      lineage: ['s1'],
      workspaceDir,
    });

  it.each([
    ['/home/u/.minimax/sessions/mvs_1/workspace', true],
    ['/home/u/.minimax/workspace', true],
    ['/home/u/.minimax/agents/mavis/workspace', true],
    ['/home/u/.minimax/v2', false],
    ['/home/u/.minimax/sessions/mvs_1', false],
    ['/home/u/.minimax', false],
    ['/home/u/project', false],
  ])('posix %s → %s', async (workspace, expected) => {
    await expect(granted(workspace, '/home/u/.minimax', 'linux')).resolves.toEqual(
      expected ? [workspace] : [],
    );
  });

  it('matches Windows paths regardless of drive and folder casing', async () => {
    const workspace = 'c:\\users\\user\\.minimax\\Sessions\\mvs_751b\\Workspace';
    await expect(granted(workspace, 'C:\\Users\\User\\.minimax', 'win32')).resolves.toEqual([
      workspace,
    ]);
    await expect(
      granted('C:\\Users\\User\\.minimax\\v2\\assets', 'C:\\Users\\User\\.minimax', 'win32'),
    ).resolves.toEqual([]);
  });
});

/**
 * Contract between the runtime's grant sources and the real permission
 * engine: every path the runtime hands the Agent inside its private data
 * directory is readable with the resolved grant, and nothing next to it is.
 * MCT-202610-A2VA9DM3: the default Session workspace and an attachment were
 * refused, the ask could not be auto-approved, and the turn waited for hours.
 */
describe('runtime-handed paths with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function writeFile(filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'synthetic\n');
    return filePath;
  }

  async function arrange() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-session-read-grants-'));
    const dataDir = path.join(root, '.minimax');
    const sessionDir = path.join(dataDir, 'v2', 'sessions', '2026', '10', '21', 'own');
    const workspace = path.join(dataDir, 'sessions', 'mvs_own', 'workspace');
    const assets = path.join(dataDir, 'v2', 'assets', '2026', '10', '21');
    const files = {
      workspaceNote: writeFile(path.join(workspace, 'notes.md')),
      attachment: writeFile(path.join(assets, '01-47-28-870-asset_own-calendar.pdf')),
      otherAttachment: writeFile(path.join(assets, '01-50-00-000-asset_other-notes.pdf')),
      toolOutput: writeFile(path.join(sessionDir, 'reports', 'tool-outputs', 'abc.txt')),
      snapshot: writeFile(path.join(sessionDir, 'snapshots', 'g1.jsonl')),
      transcript: writeFile(path.join(sessionDir, 'messages.jsonl')),
      otherWorkspaceNote: writeFile(
        path.join(dataDir, 'sessions', 'mvs_other', 'workspace', 'n.md'),
      ),
      token: writeFile(path.join(dataDir, 'auth', 'token.json')),
      config: writeFile(path.join(dataDir, 'config.yaml')),
    };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({
        mvs_child: { workspaceDir: workspace, parentSessionId: 'mvs_own' },
        mvs_own: { workspaceDir: workspace },
      }),
      sources: [
        toolOutputGrantSource({
          readableDirectory: async () => path.join(sessionDir, 'reports', 'tool-outputs'),
        }),
        compactionSnapshotGrantSource({
          inspectSnapshotsDirectory: async () => path.join(sessionDir, 'snapshots'),
        }),
        runtimeWorkspaceGrantSource({ dataDir: () => dataDir }),
        sessionAttachmentGrantSource({
          listSessionReadablePaths: async (ids) =>
            ids.includes('mvs_own') ? [files.attachment] : [],
        }),
      ],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string, target: string, toolName = 'read') => {
      const context = createToolPermissionContext({
        workingDirectory: workspace,
        dataDir,
        homeDir: root,
        agentName: 'mavis',
        sessionOwnedReadablePaths: await resolve(sessionId),
      });
      const input = toolName === 'grep' ? { pattern: 'x', path: target } : { path: target };
      return engine.checkPermission(toolName, input, context).behavior;
    };
    return { files, workspace, dataDir, decide };
  }

  it('reads every runtime-handed path', async () => {
    const { files, workspace, decide } = await arrange();

    await expect(decide('mvs_own', files.workspaceNote)).resolves.toBe('allow');
    await expect(decide('mvs_own', workspace, 'grep')).resolves.toBe('allow');
    await expect(decide('mvs_own', files.attachment)).resolves.toBe('allow');
    await expect(decide('mvs_own', files.toolOutput)).resolves.toBe('allow');
    await expect(decide('mvs_own', files.snapshot)).resolves.toBe('allow');
    // A subagent shares its parent's workspace and receives its attachments.
    await expect(decide('mvs_child', files.attachment)).resolves.toBe('allow');
  });

  it('keeps everything else in the private data directory behind an ask', async () => {
    const { files, dataDir, decide } = await arrange();

    for (const target of [
      files.otherAttachment,
      files.otherWorkspaceNote,
      files.transcript,
      files.token,
      files.config,
    ]) {
      await expect(decide('mvs_own', target)).resolves.toBe('ask');
    }
    await expect(decide('mvs_own', dataDir, 'grep')).resolves.toBe('ask');
  });
});

describe('Agent home with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  it('lets only Sessions running the Agent read the home the runtime keeps for it', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-agent-home-grant-'));
    const dataDir = path.join(root, '.minimax');
    const home = path.join(dataDir, 'lead');
    const note = path.join(home, 'worklines', 'daily.md');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, 'synthetic\n');
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({
        mvs_lead: { agentName: 'lead' },
        mvs_lead_sub: { agentName: 'worker', parentSessionId: 'mvs_lead' },
        mvs_other: { agentName: 'mavis' },
      }),
      sources: [
        agentHomeGrantSource({
          homeDirectories: (agentName) => (agentName === 'lead' ? [home] : []),
        }),
      ],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string) =>
      engine.checkPermission(
        'read',
        { path: note },
        createToolPermissionContext({
          workingDirectory: root,
          dataDir,
          homeDir: root,
          sessionOwnedReadablePaths: await resolve(sessionId),
        }),
      ).behavior;

    await expect(decide('mvs_lead')).resolves.toBe('allow');
    for (const sessionId of ['mvs_lead_sub', 'mvs_other'])
      await expect(decide(sessionId)).resolves.toBe('ask');
  });
});

/**
 * A task Bunny assigns runs in, or is told to read, its space directory under
 * `<dataDir>/bunny/spaces`. Its own files there must be readable with read,
 * glob and grep; Bunny's private files, other profiles and symlinks are not.
 */
describe('Bunny assignment space with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function writeFile(filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'synthetic\n');
    return filePath;
  }

  function arrange() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-assignment-space-grants-'));
    const dataDir = path.join(root, '.minimax');
    const spaces = path.join(dataDir, 'bunny', 'spaces');
    const defaultTask = path.join(spaces, 'default', 'artifacts', 'abcd1234-report');
    const namedSpace = path.join(spaces, 'daily');
    const project = path.join(root, 'project');
    const otherProfileSpace = path.join(root, '.minimax', 'profiles', 'other', 'bunny', 'spaces');
    const files = {
      report: writeFile(path.join(defaultTask, 'report.md')),
      spaceNotes: writeFile(path.join(namedSpace, 'artifacts', '上下文', 'notes.md')),
      bunnyState: writeFile(path.join(dataDir, 'bunny', 'state.json')),
      token: writeFile(path.join(dataDir, 'auth', 'token.json')),
      otherProfile: writeFile(path.join(otherProfileSpace, 'default', 'x', 'secret.md')),
    };
    fs.mkdirSync(project, { recursive: true });
    fs.symlinkSync(path.join(dataDir, 'auth'), path.join(defaultTask, 'auth-link'));
    const sessions: Record<string, SessionView> = {
      spaceTask: { workspaceDir: defaultTask },
      spaceTaskChild: { workspaceDir: defaultTask, parentSessionId: 'spaceTask' },
      projectTask: { workspaceDir: project },
      tampered: { workspaceDir: path.join(otherProfileSpace, 'default', 'x') },
      ordinary: { workspaceDir: defaultTask },
    };
    const spaceOf: Record<string, string> = {
      spaceTask: path.join(spaces, 'default'),
      projectTask: namedSpace,
      tampered: path.join(spaces, 'default'),
    };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom(sessions),
      sources: [
        assignmentSpaceGrantSource({
          spaceDirectory: async (sessionId) => spaceOf[sessionId],
          spacesRoot: () => spaces,
        }),
      ],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string, target: string, toolName = 'read') => {
      const context = createToolPermissionContext({
        workingDirectory: sessions[sessionId]!.workspaceDir!,
        dataDir,
        homeDir: root,
        agentName: 'mavis',
        sessionOwnedReadablePaths: await resolve(sessionId),
      });
      const input =
        toolName === 'read'
          ? { path: target }
          : { pattern: toolName === 'grep' ? 'x' : '*', path: target };
      return engine.checkPermission(toolName, input, context).behavior;
    };
    return { files, defaultTask, namedSpace, decide };
  }

  it('lets a space task and its subagents read, glob and grep their own space', async () => {
    const { files, defaultTask, decide } = arrange();
    await expect(decide('spaceTask', files.report)).resolves.toBe('allow');
    await expect(decide('spaceTask', defaultTask, 'glob')).resolves.toBe('allow');
    await expect(decide('spaceTask', defaultTask, 'grep')).resolves.toBe('allow');
    await expect(decide('spaceTaskChild', files.report)).resolves.toBe('allow');
  });

  it('lets a project task read the space directory its reminder points to', async () => {
    const { files, namedSpace, decide } = arrange();
    await expect(decide('projectTask', files.spaceNotes)).resolves.toBe('allow');
    await expect(decide('projectTask', namedSpace, 'grep')).resolves.toBe('allow');
  });

  it('keeps private files, symlinks, other profiles and unassigned sessions behind an ask', async () => {
    const { files, defaultTask, decide } = arrange();
    await expect(decide('spaceTask', files.bunnyState)).resolves.toBe('ask');
    await expect(decide('spaceTask', files.token)).resolves.toBe('ask');
    await expect(
      decide('spaceTask', path.join(defaultTask, 'auth-link', 'token.json')),
    ).resolves.toBe('ask');
    await expect(decide('tampered', files.otherProfile)).resolves.toBe('ask');
    await expect(decide('ordinary', files.report)).resolves.toBe('ask');
  });
});

describe('Bunny emergency rebuild files with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  async function arrange() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-bunny-emergency-grants-'));
    const dataDir = path.join(root, '.minimax');
    const reports = (id: string) =>
      path.join(dataDir, 'v2', 'sessions', '2026', '11', '04', id, 'reports');
    const file = (id: string) => {
      const target = path.join(reports(id), 'emergency-rebuild', 'user_message-m1.txt');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'synthetic\n');
      return target;
    };
    const files = { bunny: file('bunny'), other: file('other') };
    // Bunny's main conversation, a task it assigned, that task's subagent, and an unrelated Session.
    const conversations: Record<string, string> = { mvs_bunny: 'bunny', mvs_task: 'bunny' };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({ mvs_sub: { parentSessionId: 'mvs_task' } }),
      sources: [
        emergencyFilesGrantSource({
          conversationOf: async (sessionId) =>
            conversations[sessionId] ? `mvs_${conversations[sessionId]}` : undefined,
          readableDirectory: async (sessionId) =>
            path.join(reports(sessionId.replace('mvs_', '')), 'emergency-rebuild'),
        }),
      ],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string, target: string) => {
      const context = createToolPermissionContext({
        workingDirectory: root,
        dataDir,
        homeDir: root,
        agentName: 'mavis',
        sessionOwnedReadablePaths: await resolve(sessionId),
      });
      return engine.checkPermission('read', { path: target }, context).behavior;
    };
    return { files, decide };
  }

  it("lets Bunny, the tasks it assigned and their subagents read the rebuild's files", async () => {
    const { files, decide } = await arrange();
    await expect(decide('mvs_bunny', files.bunny)).resolves.toBe('allow');
    await expect(decide('mvs_task', files.bunny)).resolves.toBe('allow');
    await expect(decide('mvs_sub', files.bunny)).resolves.toBe('allow');
  });

  it('keeps them behind an ask for any other Session, and keeps other files behind one', async () => {
    const { files, decide } = await arrange();
    await expect(decide('mvs_unrelated', files.bunny)).resolves.not.toBe('allow');
    await expect(decide('mvs_bunny', files.other)).resolves.not.toBe('allow');
  });
});

/**
 * A Plugin Skill tells the Agent to read files next to its SKILL.md
 * (`references/*.md`). The Skill tool hands the Agent that location inside
 * the private data directory (`v2/plugin-cache/official/<digest>/skills/<skill>`).
 * MCT-202611-EF8GPZ1N: every such read was a private-data ask that Auto mode
 * could not approve, so @video-creater never started generating.
 */
describe('Plugin Skills with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function writeFile(filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'synthetic\n');
    return filePath;
  }

  function arrange() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-plugin-skill-grants-'));
    const dataDir = path.join(root, '.minimax');
    const cache = path.join(dataDir, 'v2', 'plugin-cache', 'official');
    const skillRoot = path.join(cache, 'sha256-tree-v1-4809', 'skills', 'write-h3-prompts');
    // A Skill outside the captured view, e.g. of a disabled Plugin.
    const otherSkillRoot = path.join(cache, 'sha256-tree-v1-77aa', 'skills', 'other');
    const linkedSkillRoot = path.join(cache, 'sha256-tree-v1-linked', 'skills', 'linked');
    const files = {
      skill: writeFile(path.join(skillRoot, 'SKILL.md')),
      reference: writeFile(path.join(skillRoot, 'references', 'h3-prompting.md')),
      lifecycle: writeFile(path.join(skillRoot, 'references', 'generation-lifecycle.md')),
      otherSkillReference: writeFile(path.join(otherSkillRoot, 'references', 'x.md')),
      token: writeFile(path.join(dataDir, 'auth', 'token.json')),
      config: writeFile(path.join(dataDir, 'config.yaml')),
    };
    // A Skill directory swapped for a link to auth/ must not become readable.
    fs.mkdirSync(path.dirname(linkedSkillRoot), { recursive: true });
    fs.symlinkSync(path.join(dataDir, 'auth'), linkedSkillRoot);
    const captured: Record<string, readonly { readonly location: string }[]> = {
      mvs_video: [{ location: files.skill }, { location: path.join(linkedSkillRoot, 'SKILL.md') }],
    };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({}),
      sources: [pluginSkillGrantSource({ capturedSkills: (id) => captured[id] ?? [] })],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string, target: string, toolName = 'read') => {
      const context = createToolPermissionContext({
        workingDirectory: path.join(root, 'project'),
        dataDir,
        homeDir: root,
        agentName: 'mavis',
        sessionOwnedReadablePaths: await resolve(sessionId),
      });
      const input = toolName === 'grep' ? { pattern: 'x', path: target } : { path: target };
      return engine.checkPermission(toolName, input, context).behavior;
    };
    return { files, cache, skillRoot, linkedSkillRoot, decide };
  }

  it("reads the files of a Skill the Session's Turn was given", async () => {
    const { files, skillRoot, decide } = arrange();
    await expect(decide('mvs_video', files.reference)).resolves.toBe('allow');
    await expect(decide('mvs_video', files.lifecycle)).resolves.toBe('allow');
    await expect(decide('mvs_video', skillRoot, 'grep')).resolves.toBe('allow');
  });

  it('keeps Skills outside the view, the cache, symlinks and private files behind an ask', async () => {
    const { files, cache, linkedSkillRoot, decide } = arrange();
    await expect(decide('mvs_video', files.otherSkillReference)).resolves.toBe('ask');
    await expect(decide('mvs_video', cache, 'grep')).resolves.toBe('ask');
    await expect(decide('mvs_video', path.join(linkedSkillRoot, 'token.json'))).resolves.toBe(
      'ask',
    );
    await expect(decide('mvs_video', files.token)).resolves.toBe('ask');
    await expect(decide('mvs_video', files.config)).resolves.toBe('ask');
    // A Session whose Turn holds no Plugin Skill gets no grant.
    await expect(decide('mvs_other', files.reference)).resolves.toBe('ask');
  });
});

/**
 * A Plugin Agent's prompt names files in its package through `${PLUGIN_ROOT}`,
 * which the runtime expands to the package root inside the private data
 * directory (`v2/plugin-cache/official/<digest>`). The Task Session running
 * that Agent reads its package; nothing else does (MCT-202611-EF8GPZ1N review).
 */
describe('Plugin Agent package with the real permission engine', () => {
  let root = '';

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  function writeFile(filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'synthetic\n');
    return filePath;
  }

  function arrange() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-plugin-agent-grants-'));
    const dataDir = path.join(root, '.minimax');
    const cache = path.join(dataDir, 'v2', 'plugin-cache', 'official');
    const packageRoot = path.join(cache, 'sha256-tree-v1-review');
    const otherRoot = path.join(cache, 'sha256-tree-v1-other');
    const linkedRoot = path.join(cache, 'sha256-tree-v1-linked');
    const files = {
      rules: writeFile(path.join(packageRoot, 'rules.md')),
      script: writeFile(path.join(packageRoot, 'scripts', 'scan.sh')),
      otherRules: writeFile(path.join(otherRoot, 'rules.md')),
      token: writeFile(path.join(dataDir, 'auth', 'token.json')),
      config: writeFile(path.join(dataDir, 'config.yaml')),
    };
    // A package root swapped for a link to auth/ must not become readable.
    fs.symlinkSync(path.join(dataDir, 'auth'), linkedRoot);
    const view = [
      {
        scopedName: 'Review-Kit:Reviewer',
        packageDigest: 'sha256:review',
        pluginRoot: packageRoot,
      },
      { scopedName: 'other:helper', packageDigest: 'sha256:other', pluginRoot: otherRoot },
      { scopedName: 'linked:agent', packageDigest: 'sha256:linked', pluginRoot: linkedRoot },
    ];
    const identities: Record<string, { scopedName: string; packageDigest: string }> = {
      mvs_reviewer: { scopedName: 'review-kit:reviewer', packageDigest: 'sha256:review' },
      // The Plugin was updated after this Task froze its definition.
      mvs_stale: { scopedName: 'review-kit:reviewer', packageDigest: 'sha256:old' },
      mvs_linked: { scopedName: 'linked:agent', packageDigest: 'sha256:linked' },
    };
    const pluginAgentOf = vi.fn(async (sessionId: string) => identities[sessionId]);
    const captured: Record<string, typeof view> = {
      mvs_reviewer: view,
      mvs_stale: view,
      mvs_linked: view,
      mvs_ordinary: view,
    };
    const resolve = createSessionReadableGrantResolver({
      loadSession: sessionsFrom({}),
      sources: [
        pluginAgentPackageGrantSource({
          capturedAgents: (sessionId) => captured[sessionId] ?? [],
          pluginAgentOf,
        }),
      ],
    });
    const engine = new PermissionEngine();
    registerDefaultCheckers(engine);
    const decide = async (sessionId: string, target: string, toolName = 'read') => {
      const context = createToolPermissionContext({
        workingDirectory: path.join(root, 'project'),
        dataDir,
        homeDir: root,
        agentName: 'worker',
        sessionOwnedReadablePaths: await resolve(sessionId),
      });
      const input = toolName === 'grep' ? { pattern: 'x', path: target } : { path: target };
      return engine.checkPermission(toolName, input, context).behavior;
    };
    return { files, cache, packageRoot, linkedRoot, decide, pluginAgentOf };
  }

  it('lets the Task Session running a Plugin Agent read its own package', async () => {
    const { files, packageRoot, decide } = arrange();
    await expect(decide('mvs_reviewer', files.rules)).resolves.toBe('allow');
    await expect(decide('mvs_reviewer', files.script)).resolves.toBe('allow');
    await expect(decide('mvs_reviewer', packageRoot, 'grep')).resolves.toBe('allow');
  });

  it('keeps other packages, stale or linked packages and private files behind an ask', async () => {
    const { files, cache, linkedRoot, decide } = arrange();
    await expect(decide('mvs_reviewer', files.otherRules)).resolves.toBe('ask');
    await expect(decide('mvs_reviewer', cache, 'grep')).resolves.toBe('ask');
    await expect(decide('mvs_reviewer', files.token)).resolves.toBe('ask');
    await expect(decide('mvs_reviewer', files.config)).resolves.toBe('ask');
    await expect(decide('mvs_stale', files.rules)).resolves.toBe('ask');
    await expect(decide('mvs_linked', path.join(linkedRoot, 'token.json'))).resolves.toBe('ask');
    // An ordinary Session is not a Plugin Agent, even while Plugin Agents are enabled.
    await expect(decide('mvs_ordinary', files.rules)).resolves.toBe('ask');
  });

  it('does not look the Session up when its Turn holds no Plugin Agent', async () => {
    const { files, decide, pluginAgentOf } = arrange();
    await expect(decide('mvs_idle', files.rules)).resolves.toBe('ask');
    expect(pluginAgentOf).not.toHaveBeenCalled();
  });
});
