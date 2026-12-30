import { normalizeWindowsShellBase } from '../../agent-shell/index.js';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import {
  parseAgentCoordinationConfig,
  type AgentCoordinationConfig,
} from '@mavis/shared/agent-coordination';
import {
  isAgentBuiltinToolEnabled,
  parseAgentCapabilityConfig,
  type AgentCapabilityConfig,
} from '@mavis/config';

import type {
  AgentAppMode,
  AgentPromptMode,
  AgentPromptSnapshot,
  AgentPromptChannel,
  AgentStoreIdentity,
  AgentSurfaceFlags,
  BuiltinAgentDefinition,
} from '../contracts.js';
import {
  BUILTIN_ROSTER_FILE,
  FEATURE_FILES,
  PRIMARY_AGENT_NAME,
  PTC_SECTION_FILE,
  builtinSurfaceFlagPreset,
  canonicalBuiltinName,
  defaultLocale,
  legacyNamesFor,
  surfacePromptFiles,
  toSurfaceRenderInput,
  type BuiltinAgentPromptParts,
  type BuiltinAgentRenderer,
  type BuiltinRenderInput,
  type BuiltinSurfaceRenderInput,
} from './definitions.js';
import {
  createBuiltinPromptContext,
  parseFrontmatter,
  renderBuiltinTemplate,
  stripFrontmatter,
} from './prompt-renderer.js';
import { captureLocalPromptAssets, resolveBuiltinPromptAssetsDir } from './prompt-assets.js';
import { parseAgentSurfaceSwitches } from '../storage/agent-surface-switches.js';
import { BUILTIN_AGENT_RENDERERS } from './renderers.js';

export {
  canonicalBuiltinName,
  legacyNamesFor,
  resolveCanonicalCapabilities,
} from './definitions.js';

export interface BuiltinCatalogOptions {
  readonly assetsDir?: string;
  readonly freezeLocalPrompts?: boolean;
  /** Built-in Agents that render their own prompt; defaults to the bundled registrations. */
  readonly renderers?: ReadonlyMap<string, BuiltinAgentRenderer>;
}

export interface BuiltinRenderOutput {
  readonly promptSnapshot?: AgentPromptSnapshot;
  readonly agentSystemPrompt: string;
  readonly persona?: string;
  readonly corePrompt: string;
  readonly surfacePrompt: string;
  readonly identity: AgentStoreIdentity;
  readonly assetAgentName: string;
}

export interface BuiltinCanonicalContent {
  readonly persona?: string;
  readonly systemPrompt?: string;
}

export type {
  BuiltinPtcRender,
  BuiltinRenderInput,
  BuiltinSurfaceRenderInput,
} from './definitions.js';

interface ModeAssetInput {
  readonly agentName: string;
  readonly appMode: AgentAppMode;
  readonly locale: string;
  readonly channel: AgentPromptChannel;
  readonly kind: 'persona' | 'system';
}

function collectDefaultDescriptions(personas: readonly (string | undefined)[]): string[] {
  return Array.from(
    new Set(
      personas
        .map((raw) => parseFrontmatter(raw ?? '').frontmatter.description)
        .filter((desc): desc is string => typeof desc === 'string' && desc.trim().length > 0),
    ),
  );
}

function toStoreIdentity(frontmatter: Record<string, unknown>): AgentStoreIdentity {
  return {
    ...(typeof frontmatter.display_name === 'string'
      ? { displayName: frontmatter.display_name }
      : {}),
    ...(typeof frontmatter.description === 'string'
      ? { description: frontmatter.description }
      : {}),
    ...(typeof frontmatter.avatar === 'string' ? { avatar: frontmatter.avatar } : {}),
  };
}

export class BuiltinAgentCatalog {
  private readonly assetsDirOverride: string | undefined;
  private readonly freezeLocalPrompts: boolean;
  private readonly renderers: ReadonlyMap<string, BuiltinAgentRenderer>;
  private localPromptAssets?: Promise<ReadonlyMap<string, string>>;
  private cachedAssetsKey?: string;
  private cachedRoster?: Promise<string[]>;
  private readonly cachedDefinitions = new Map<string, Promise<BuiltinAgentDefinition>>();

  constructor(options: BuiltinCatalogOptions = {}) {
    this.assetsDirOverride = options.assetsDir?.trim() || undefined;
    this.freezeLocalPrompts = options.freezeLocalPrompts === true;
    this.renderers = options.renderers ?? BUILTIN_AGENT_RENDERERS;
  }

  async listDefinitions(locale = 'en'): Promise<readonly BuiltinAgentDefinition[]> {
    const names = await this.readRoster();
    return Promise.all(names.map((name) => this.readDefinition(name, locale)));
  }

  async hasBuiltin(name: string): Promise<boolean> {
    const canonical = canonicalBuiltinName(name);
    return (await this.readRoster()).includes(canonical);
  }

  private ensureAssetCacheScope(): void {
    const key = (process.env.MAVIS_BUILTIN_AGENTS_V2_DIR?.trim() || this.assetsDirOverride) ?? '';
    if (this.cachedAssetsKey !== key) {
      this.cachedAssetsKey = key;
      this.cachedRoster = undefined;
      this.cachedDefinitions.clear();
    }
  }

  async readDefinition(name: string, locale = 'en'): Promise<BuiltinAgentDefinition> {
    const canonical = canonicalBuiltinName(name);
    this.ensureAssetCacheScope();
    const cacheKey = `${canonical}:${locale}`;
    const existing = this.cachedDefinitions.get(cacheKey);
    if (existing) return existing;
    const pending = this.loadDefinition(canonical, name, locale);
    this.cachedDefinitions.set(cacheKey, pending);
    pending.catch(() => {
      if (this.cachedDefinitions.get(cacheKey) === pending) {
        this.cachedDefinitions.delete(cacheKey);
      }
    });
    return pending;
  }

  private async loadDefinition(canonical: string, name: string, locale: string): Promise<BuiltinAgentDefinition> {
    if (!(await this.readRoster()).includes(canonical)) {
      throw new Error(`Built-in Agent definition is not in the roster: ${name}`);
    }
    const agentDir = join(await this.assetsDir(), canonical);
    const [persona, personaEn, personaZh] = await Promise.all([
      this.readLocalizedPersona(agentDir, locale),
      this.readOptionalFile(join(agentDir, 'PERSONA.md')),
      this.readOptionalFile(join(agentDir, 'PERSONA-zh.md')),
    ]);
    const defaultDescriptions = collectDefaultDescriptions([persona, personaEn, personaZh]);
    const { capabilityOverride, coordination, preloadSkills, surfaceFlags } =
      await this.readAgentConfig(agentDir, canonical);
    const identity = toStoreIdentity(parseFrontmatter(persona ?? '').frontmatter);
    return {
      name: canonical,
      role: canonical === PRIMARY_AGENT_NAME ? 'orchestrator' : canonical,
      legacyNames: legacyNamesFor(canonical),
      identity,
      ...(defaultDescriptions.length > 0 ? { defaultDescriptions } : {}),
      ...(capabilityOverride ? { capabilityOverride } : {}),
      ...(coordination ? { coordination } : {}),
      ...(preloadSkills ? { preloadSkills } : {}),
      surfaceFlags,
    };
  }

  async render(
    input: BuiltinRenderInput,
    agentSystemTemplate?: string,
  ): Promise<BuiltinRenderOutput> {
    const canonical = canonicalBuiltinName(input.agentName);
    const definition = await this.readDefinition(canonical);
    const parts = await this.renderAgentParts(canonical, input, agentSystemTemplate);
    const surface =
      this.renderers.get(canonical)?.standalone === true ||
      (canonical === PRIMARY_AGENT_NAME && usesV2Prompts(input) && input.surface !== 'task-child')
        ? { core: '' }
        : await this.readSurfaceParts(canonical, input);
    const sharedBase = await this.renderSharedBaseParts(input, definition.role, {
      includeAllLayer: canonical !== PRIMARY_AGENT_NAME || parts.coreTemplate === undefined,
    });
    return {
      ...(parts.persona ? { persona: parts.persona } : {}),
      corePrompt: [parts.agentPrompt.trim(), sharedBase.core.trim()].filter(Boolean).join('\n\n'),
      agentSystemPrompt: parts.agentPrompt,
      ...(parts.promptSnapshot ? { promptSnapshot: parts.promptSnapshot } : {}),
      surfacePrompt: surface.core,
      identity: definition.identity,
      assetAgentName: canonical,
    };
  }

  private async renderAgentParts(
    canonical: string,
    input: BuiltinRenderInput,
    agentSystemTemplate?: string,
  ): Promise<BuiltinAgentPromptParts> {
    const renderer = this.renderers.get(canonical);
    if (renderer)
      return renderer.renderParts({ agentDir: join(await this.assetsDir(), canonical), input });
    const [personaTemplate, coreTemplate, featurePrompts] = await Promise.all([
      agentSystemTemplate === undefined
        ? this.readPromptAsset(canonical, input, 'persona')
        : Promise.resolve(undefined),
      agentSystemTemplate === undefined
        ? this.readPromptAsset(canonical, input, 'system')
        : Promise.resolve(agentSystemTemplate),
      this.renderFeaturePrompts(canonical, input),
    ]);
    const context = this.context(input, featurePrompts);
    const persona = personaTemplate
      ? stripFrontmatter(this.renderTemplate(personaTemplate, context, `${canonical}/persona`))
      : undefined;
    const agentPrompt = coreTemplate
      ? this.renderTemplate(
          coreTemplate,
          context,
          agentSystemTemplate === undefined ? `${canonical}/system` : `${canonical}/agent.md`,
        )
      : '';
    const promptSnapshot: AgentPromptSnapshot | undefined = usesV2Prompts(input)
      ? {
          mode: resolvePromptMode(input),
          ...(input.promptVersion ? { version: input.promptVersion } : {}),
          template: coreTemplate ?? '',
          systemPrompt: agentPrompt,
        }
      : undefined;
    return { persona, coreTemplate, agentPrompt, promptSnapshot };
  }

  /**
   * Renders the PTC section with the Turn's own context (tool switches) before
   * the main templates insert it.
   */
  async renderPtcSection(input: BuiltinRenderInput): Promise<string> {
    const template = await this.readPromptAssetFile(PTC_SECTION_FILE);
    if (template === undefined)
      throw new Error(`Mandatory V2 PTC prompt is missing: ${PTC_SECTION_FILE}.`);
    return this.renderTemplate(template, this.context(input, {}), PTC_SECTION_FILE).trim();
  }

  renderPromptSnapshot(
    input: BuiltinRenderInput,
    snapshot: AgentPromptSnapshot,
  ): AgentPromptSnapshot {
    return {
      ...snapshot,
      systemPrompt: this.renderTemplate(
        snapshot.template,
        this.context(input, {}),
        'saved V2 system',
      ),
    };
  }

  /** Reads only the built-in Agent's own prompt assets; shared base layers are excluded. */
  async readCanonicalContent(input: BuiltinRenderInput): Promise<BuiltinCanonicalContent> {
    const rendered = await this.renderAgentParts(canonicalBuiltinName(input.agentName), input);
    return {
      ...(rendered.persona === undefined ? {} : { persona: rendered.persona }),
      ...(rendered.coreTemplate === undefined ? {} : { systemPrompt: rendered.agentPrompt }),
    };
  }

  /**
   * Reads the bundled seed without rendering it, so a canonical `agent.md`
   * can keep the mode and capability placeholders needed by later turns.
   */
  async readCanonicalTemplate(input: BuiltinRenderInput): Promise<BuiltinCanonicalContent> {
    const canonical = canonicalBuiltinName(input.agentName);
    const renderer = this.renderers.get(canonical);
    if (renderer)
      return renderer.readCanonicalTemplate({
        agentDir: join(await this.assetsDir(), canonical),
        input,
      });
    if (canonical === PRIMARY_AGENT_NAME && usesV2Prompts(input)) {
      const templates = await Promise.all(
        (['coding', 'work', 'tui'] as const).map(async (mode) => {
          const path = posix.join('_v2', mode, 'SYSTEM.md.hbs');
          const template = await this.readPromptAssetFile(path);
          if (template === undefined)
            throw new Error(`Mandatory V2 Agent prompt is missing: ${path}.`);
          return `{{#if mode.${mode}}}\n${template}\n{{/if}}`;
        }),
      );
      return { systemPrompt: templates.join('\n\n') };
    }
    const [personaTemplate, systemPrompt] = await Promise.all([
      this.readPromptAsset(canonical, input, 'persona'),
      this.readPromptAsset(canonical, input, 'system'),
    ]);
    return {
      ...(personaTemplate === undefined ? {} : { persona: stripFrontmatter(personaTemplate) }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
    };
  }

  async renderSurfacePrompt(input: BuiltinSurfaceRenderInput): Promise<string> {
    const files = surfacePromptFiles(input.surface);
    const custom = await this.readSurfaceOverride(input.agentConfigDir, files.fallback);
    const renderInput = toSurfaceRenderInput(input);
    const defaults = await this.readSurfaceParts('_default', renderInput);
    const rendered = custom ?? defaults.core;
    return this.ensureDelegatedTaskContract(rendered, renderInput, defaults.core);
  }

  async renderSharedBasePrompt(
    input: BuiltinRenderInput,
    agentRole: string,
    options: { readonly includeAllLayer?: boolean } = {},
  ): Promise<string> {
    const parts = await this.renderSharedBaseParts(input, agentRole, options);
    return parts.core;
  }

  async renderSharedBaseParts(
    input: BuiltinRenderInput,
    agentRole: string,
    options: { readonly includeAllLayer?: boolean } = {},
  ): Promise<{ readonly core: string }> {
    // A non-primary built-in's role is its own name, so its renderer is found by role too.
    if (this.renderers.get(agentRole)?.standalone === true) return { core: '' };
    const root = usesV2Prompts(input) ? '_v2' : '_default';
    const files = sharedBaseFiles(input, agentRole, options.includeAllLayer !== false);
    const core: string[] = [];
    for (const file of files) {
      const templates = await this.readLayerTemplates(input, root, `${file}.md.hbs`);
      if (templates.core === undefined)
        throw new Error(`Mandatory local-runtime-v2 base prompt is missing: ${file}.md.hbs.`);
      const parts = this.renderLayerParts(input, `${root}/${file}`, templates);
      core.push(
        file === 'prompt-base-windows' ? normalizeWindowsShellBase(parts.core) : parts.core,
      );
    }
    core.push(await this.inlineTerminalPrompt(input));
    return {
      core: core
        .map((part) => part.trim())
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  private async inlineTerminalPrompt(input: BuiltinRenderInput): Promise<string> {
    if (input.inlineActions !== true || input.surface !== 'interactive') return '';
    const prompt = await this.readPromptAssetFile('_v2/INLINE_TERMINAL.md.hbs');
    return prompt ? `${prompt}\nLocal host platform: ${process.platform}.` : '';
  }

  private renderLayerParts(
    input: BuiltinRenderInput,
    source: string,
    templates: { readonly core?: string },
  ) {
    const context = {
      ...this.context(input, {}),
      layer: {
        base: source.endsWith('/prompt-base-all'),
        worker: source.endsWith('/prompt-base-worker'),
        root: source.endsWith('/prompt-session-root.md.hbs'),
        branch: source.endsWith('/prompt-session-branch.md.hbs'),
      },
    };
    return {
      core: this.renderTemplate(templates.core ?? '', context, `${source}/core`).trim(),
    };
  }

  private async readLayerTemplates(input: BuiltinRenderInput, root: string, file: string) {
    const v2 = usesV2Prompts(input);
    if (v2) {
      return {
        core: await this.readPromptAssetFile('_v2/AGENT_CONTEXT.md.hbs'),
      };
    }
    const directory = root;
    const fallback = file.replace(/\.hbs$/u, '');
    const core = await this.readFirstPromptAsset([
      posix.join(directory, file),
      posix.join(directory, fallback),
    ]);
    return { core };
  }

  private async readSurfaceOverride(
    agentConfigDir: string | undefined,
    fallback: string,
  ): Promise<string | undefined> {
    return agentConfigDir ? this.readOptionalFile(join(agentConfigDir, fallback)) : undefined;
  }

  private ensureDelegatedTaskContract(
    rendered: string,
    input: BuiltinRenderInput,
    contract: string,
  ): string {
    if (input.surface !== 'task-child' || rendered.includes('## Delegated Task Contract')) {
      return rendered;
    }
    return [rendered.trim(), contract].filter(Boolean).join('\n\n');
  }

  private async readSurfaceParts(canonical: string, input: BuiltinRenderInput) {
    const files = surfacePromptFiles(input.surface);
    const roots = usesV2Prompts(input) ? ['_v2'] : [canonical, '_default'];
    for (const root of new Set(roots)) {
      const templates = await this.readLayerTemplates(input, root, files.template);
      if (templates.core !== undefined) {
        return this.renderLayerParts(input, `${root}/${files.template}`, templates);
      }
    }
    if (input.promptProfile === 'tui')
      throw new Error(`Mandatory TUI surface prompt is missing: ${files.template}.`);
    return { core: '' };
  }

  private async readPromptAsset(
    canonical: string,
    input: BuiltinRenderInput,
    kind: 'persona' | 'system',
  ): Promise<string | undefined> {
    const v2 = usesV2Prompts(input);
    if (v2) {
      if (kind === 'persona') return undefined;
      const path =
        canonical === PRIMARY_AGENT_NAME
          ? posix.join('_v2', resolvePromptMode(input), 'SYSTEM.md.hbs')
          : posix.join('_v2', `${canonical}.md.hbs`);
      const template = await this.readPromptAssetFile(path);
      if (template === undefined) throw new Error(`Mandatory V2 Agent prompt is missing: ${path}.`);
      return template;
    }
    if (canonical === PRIMARY_AGENT_NAME) {
      const mode = input.appMode;
      const template = await this.readModeAsset({
        agentName: canonical,
        appMode: mode,
        locale: 'en',
        channel: input.promptChannel,
        kind,
      });
      if (template === undefined)
        throw new Error(`Mandatory ${mode} Mavis ${kind} prompt is missing.`);
      return template;
    }
    const directory = canonical;
    return kind === 'persona'
      ? this.readLocalizedPromptAsset(directory, 'en')
      : this.readFirstPromptAsset([
          posix.join(directory, 'system-prompt.md.hbs'),
          posix.join(directory, 'system-prompt.md'),
        ]);
  }

  async resolveAssetsDir(): Promise<string> {
    return this.assetsDir();
  }

  async readGreetingTemplate(locale = defaultLocale()): Promise<string> {
    const localized = locale.toLowerCase().startsWith('zh') ? 'greeting-zh.md' : 'greeting.md';
    return (
      (await this.readPromptAssetFile(localized)) ??
      (await this.readPromptAssetFile('greeting.md')) ??
      ''
    );
  }

  private async readRoster(): Promise<string[]> {
    const raw = await readFile(join(await this.assetsDir(), BUILTIN_ROSTER_FILE), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) throw new Error('Built-in Agent roster must be an array.');
    const names = parsed.filter((value): value is string => typeof value === 'string');
    return names.map((name) => canonicalBuiltinName(name));
  }

  /**
   * `skills` is the Agent's preload list, as for every Agent: it is not a
   * Builtin Skill override, so it does not limit Skills and may name any Skill.
   */
  private async readAgentConfig(
    agentDir: string,
    canonical: string,
  ): Promise<{
    readonly capabilityOverride?: AgentCapabilityConfig;
    readonly coordination?: AgentCoordinationConfig;
    readonly preloadSkills?: readonly string[];
    readonly surfaceFlags: AgentSurfaceFlags;
  }> {
    const raw = await this.readOptionalFile(join(agentDir, 'agent.md'));
    if (raw === undefined) {
      return { surfaceFlags: resolveBuiltinSurfaceFlags(canonical, {}, `${agentDir}/agent.md`) };
    }
    const source = `${agentDir}/agent.md`;
    const frontmatter = parseFrontmatter(raw).frontmatter;
    const capabilityFields = Object.fromEntries(
      ['persona', 'tools', 'builtinTools', 'features']
        .filter((key) => Object.hasOwn(frontmatter, key))
        .map((key) => [key, frontmatter[key]]),
    );
    const capabilityOverride =
      Object.keys(capabilityFields).length > 0
        ? parseAgentCapabilityConfig(capabilityFields, source)
        : undefined;
    const mavis = readMavisExtension(frontmatter, source);
    const coordination = parseAgentCoordinationConfig(mavis.coordination, source);
    const preloadSkills = parseBuiltinPreloadSkills(frontmatter.skills, source);
    return {
      ...(capabilityOverride ? { capabilityOverride } : {}),
      ...(coordination ? { coordination } : {}),
      ...(preloadSkills ? { preloadSkills } : {}),
      surfaceFlags: resolveBuiltinSurfaceFlags(canonical, mavis, source),
    };
  }

  private async renderFeaturePrompts(
    canonical: string,
    input: BuiltinRenderInput,
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const v2 = usesV2Prompts(input);
    if (v2) return result;
    const featureDir = posix.join(canonical, 'features');
    for (const [key, fileName] of Object.entries(FEATURE_FILES)) {
      if (key === 'cron' && input.cronEnabled === false) {
        result[key] = '';
        continue;
      }
      const template = await this.readPromptAssetFile(posix.join(featureDir, fileName));
      if (template === undefined) {
        result[key] = '';
        continue;
      }
      const rendered = this.renderTemplate(
        template,
        this.context(input, result),
        `features/${fileName}`,
      );
      result[key] = rendered;
    }
    return result;
  }

  private context(
    input: BuiltinRenderInput,
    featurePrompts: Readonly<Record<string, string>>,
  ): Record<string, unknown> {
    return createBuiltinPromptContext(input, featurePrompts);
  }

  private renderTemplate(
    template: string,
    context: Record<string, unknown>,
    source: string,
  ): string {
    return renderBuiltinTemplate(template, context, source);
  }

  private async readModeAsset(input: ModeAssetInput): Promise<string | undefined> {
    const base = posix.join(input.agentName, 'modes', input.appMode);
    const channels: AgentPromptChannel[] =
      input.channel === 'internal' ? ['internal', 'online'] : ['online'];
    for (const candidate of channels) {
      const dir = posix.join(base, candidate);
      const template =
        input.kind === 'system'
          ? await this.readPromptAssetFile(posix.join(dir, 'SYSTEM.md.hbs'))
          : await this.readLocalizedPromptAsset(dir, input.locale, '.md.hbs');
      if (template !== undefined) return template;
    }
    return undefined;
  }

  private async readLocalizedPersona(
    dir: string,
    locale: string,
    suffix = '.md',
  ): Promise<string | undefined> {
    const lang = locale.trim().toLowerCase().split(/[-_]/u)[0] || 'en';
    const candidates = [
      lang.startsWith('zh') ? `PERSONA-zh${suffix}` : `PERSONA-${lang}${suffix}`,
      `PERSONA${suffix}`,
      'PERSONA.md',
    ];
    return this.readFirst(dir, candidates);
  }

  private async readLocalizedPromptAsset(
    relativeDir: string,
    locale: string,
    suffix = '.md',
  ): Promise<string | undefined> {
    const lang = locale.trim().toLowerCase().split(/[-_]/u)[0] || 'en';
    const candidates = [
      lang.startsWith('zh') ? `PERSONA-zh${suffix}` : `PERSONA-${lang}${suffix}`,
      `PERSONA${suffix}`,
      'PERSONA.md',
    ].map((name) => posix.join(relativeDir, name));
    return this.readFirstPromptAsset(candidates);
  }

  private async readFirstPromptAsset(
    relativePaths: readonly string[],
  ): Promise<string | undefined> {
    for (const relativePath of relativePaths) {
      const content = await this.readPromptAssetFile(relativePath);
      if (content !== undefined) return content;
    }
    return undefined;
  }

  private async readPromptAssetFile(relativePath: string): Promise<string | undefined> {
    if (this.freezeLocalPrompts) {
      return (await this.frozenAssets()).get(relativePath);
    }
    return this.readOptionalFile(join(await this.assetsDir(), relativePath));
  }

  private frozenAssets(): Promise<ReadonlyMap<string, string>> {
    this.localPromptAssets ??= this.captureLocalAssets();
    return this.localPromptAssets;
  }

  private async captureLocalAssets(): Promise<ReadonlyMap<string, string>> {
    return captureLocalPromptAssets(await this.assetsDir());
  }

  private async readFirst(dir: string, fileNames: readonly string[]): Promise<string | undefined> {
    for (const fileName of fileNames) {
      const content = await this.readOptionalFile(join(dir, fileName));
      if (content !== undefined) return content;
    }
    return undefined;
  }

  private async readOptionalFile(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return undefined;
    }
  }

  private async assetsDir(): Promise<string> {
    return resolveBuiltinPromptAssetsDir(this.assetsDirOverride);
  }
}

function resolvePromptMode(input: BuiltinRenderInput): AgentPromptMode {
  return input.promptMode ?? (input.promptProfile === 'tui' ? 'tui' : input.appMode);
}

function sharedBaseFiles(
  input: BuiltinRenderInput,
  agentRole: string,
  includeAllLayer: boolean,
): readonly string[] {
  return [
    ...(includeAllLayer ? ['prompt-base-all'] : []),
    ...(!usesV2Prompts(input) &&
    process.platform === 'win32' &&
    isAgentBuiltinToolEnabled(input.capabilities, 'bash')
      ? ['prompt-base-windows']
      : []),
    ...(agentRole === 'orchestrator' ? [] : ['prompt-base-worker']),
  ];
}

function usesV2Prompts(input: BuiltinRenderInput): boolean {
  return (
    input.promptProfile === 'desktop' ||
    input.promptProfile === 'tui' ||
    input.promptMode !== undefined
  );
}

function readMavisExtension(
  frontmatter: Readonly<Record<string, unknown>>,
  source: string,
): Readonly<Record<string, unknown>> {
  const value = frontmatter['x-mavis'];
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid x-mavis in ${source}: must be a mapping`);
  }
  return value as Record<string, unknown>;
}

/**
 * Bundled `x-mavis` switches, falling back to the built-in code preset and then
 * to the contract default (true). Startup writes the result into the canonical
 * file; the runtime reads that file, so a user edit still wins until restart.
 */
function resolveBuiltinSurfaceFlags(
  canonical: string,
  mavis: Readonly<Record<string, unknown>>,
  source: string,
): AgentSurfaceFlags {
  const preset = builtinSurfaceFlagPreset(canonical);
  // The field list and the optional-boolean rule live in one place; this only
  // supplies the bundled-source error wording.
  const declared = parseAgentSurfaceSwitches(
    mavis,
    (field) => new Error(`Invalid configuration at ${source}: ${field} must be a boolean`),
  );
  return {
    showInImBinding: declared.showInImBinding ?? preset?.showInImBinding ?? true,
    showInAgentList: declared.showInAgentList ?? preset?.showInAgentList ?? true,
    dispatchable: declared.dispatchable ?? preset?.dispatchable ?? true,
  };
}

function parseBuiltinPreloadSkills(value: unknown, path: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)
  ) {
    throw new Error(`Invalid configuration at ${path}.skills: must be an array of Skill names`);
  }
  return value.map((entry: string) => entry.trim());
}
