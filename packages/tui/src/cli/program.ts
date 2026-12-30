import { resolve } from 'node:path';
import { Command, InvalidArgumentError, type Option } from 'commander';
import type { MavisRegion } from '@mavis/config';
import type { LoginAccountHoldCheck } from './auth-command.js';
import { parsePluginSelector } from '@mavis/shared';
import { TuiContributionRegistry } from '../contributions/index.js';
import type { RawTuiExecOptions } from '../headless/invocation.js';
import {
  applyAcpCliContract,
  applyExecCliContract,
  applyExecReviewCliContract,
  applyInteractiveCliContract,
  applyProfileCliOption,
  inheritProfileOption,
  inheritPtcOption,
  rejectUnsupportedProfileOption,
  resolveInteractiveLaunchRequest,
  type RawTuiAcpOptions,
  type RawTuiInteractiveOptions,
  type TuiInteractiveLaunchRequest,
} from './contract.js';
import type { McodeProviderCliRequest } from './provider-command.js';
import type { McodeMcpCliRequest, McodeMcpPluginSelector } from './mcp-command.js';
import {
  isModelProviderApiFormat,
  MCODE_PROVIDER_API_FORMATS,
  type McodeProviderApiFormat,
} from '../provider/contract.js';
import {
  normalizeMcodePluginMarketplace,
  type McodePluginCliRequest,
  type McodePluginMarketplace,
} from '../plugin/contract.js';
import { resolveTuiManagedBackendLane } from './environment.js';
import { setSelectedTuiCliProfile } from '../runtime/data-dir.js';
import {
  inheritSystemPromptOptions,
  rejectUnsupportedSystemPromptOptions,
  resolveSystemPromptOverrides,
  SYSTEM_PROMPT_OPTION_NAMES,
  type SystemPromptOverrides,
} from './system-prompt-options.js';
import type { McodeTelemetryCliAction } from './telemetry-command.js';

export type { TuiInteractiveLaunchRequest } from './contract.js';

const PLUGIN_MARKETPLACE_HELP = 'official, local, or an added marketplace name';

export interface TuiCliCommandContribution {
  readonly id: string;
  readonly order?: number;
  readonly name: string;
  readonly register: (program: Command, options: CreateTuiProgramOptions) => void;
}

export interface CreateTuiProgramOptions {
  version: string;
  launchTui: (request: TuiInteractiveLaunchRequest) => Promise<void>;
  runExec: (
    prompt: string | undefined,
    commandOptions: RawTuiExecOptions,
    lane?: string,
  ) => Promise<void>;
  runAcp?: (
    lane?: string,
    systemPromptOverrides?: SystemPromptOverrides,
    ptc?: boolean,
    profile?: string,
    config?: string,
  ) => Promise<void>;
  runLogin: (
    region?: MavisRegion,
    openBrowser?: boolean,
    accountHoldCheck?: LoginAccountHoldCheck,
  ) => Promise<void>;
  runLogout: (region?: MavisRegion) => Promise<void>;
  runUpdate: () => Promise<void>;
  runProvider?: (request: McodeProviderCliRequest, lane?: string) => Promise<void>;
  runPlugin?: (request: McodePluginCliRequest, lane?: string) => Promise<void>;
  runTelemetry?: (action: McodeTelemetryCliAction) => Promise<void>;
  runMcp?: (request: McodeMcpCliRequest, lane?: string) => Promise<void>;
  exposeManagedBackendLane?: boolean;
  /** False in a package without the advisor (`beta.advisor`): `--advisor` is not registered. */
  exposeAdvisor?: boolean;
  /** Registers the Bunny CLI shortcut; every distribution ships the Bunny Agent. */
  exposeBunny?: boolean;
  resolveLane?: typeof resolveTuiManagedBackendLane;
  allowStartupEnvironmentSelection?: boolean;
  commandContributions?: readonly TuiCliCommandContribution[];
}

export function createTuiProgram(options: CreateTuiProgramOptions): Command {
  let activeLane: string | undefined;
  let activeProfile: string | undefined;
  const withLane = <T extends object>(request: T): T & { lane?: string } => ({
    ...request,
    ...(activeLane ? { lane: activeLane } : {}),
  });
  const runProvider = (request: McodeProviderCliRequest) =>
    activeLane
      ? requireProviderRunner(options)(request, activeLane)
      : requireProviderRunner(options)(request);
  const runPlugin = (request: McodePluginCliRequest) =>
    activeLane
      ? requirePluginRunner(options)(request, activeLane)
      : requirePluginRunner(options)(request);
  const runMcp = (request: McodeMcpCliRequest) =>
    activeLane
      ? requireMcpRunner(options)(request, activeLane)
      : requireMcpRunner(options)(request);
  const program = applyInteractiveCliContract(
    new Command()
      .name('mcode')
      .description('Minimax Code — terminal coding agent')
      .version(options.version)
      .enablePositionalOptions(),
    {
      allowStartupEnvironmentSelection: options.allowStartupEnvironmentSelection,
      exposeManagedBackendLane: options.exposeManagedBackendLane,
      exposeAdvisor: options.exposeAdvisor,
      exposeBunny: options.exposeBunny,
    },
  ).action((prompt: string | undefined, commandOptions: RawTuiInteractiveOptions) =>
    options.launchTui(withLane(resolveInteractiveLaunchRequest(prompt, commandOptions))),
  );

  program.hook('preAction', (_program, actionCommand) => {
    if (actionCommand !== program && program.opts<RawTuiInteractiveOptions>().bunny) {
      throw new Error('--bunny is only supported by the interactive TUI, not subcommands.');
    }
    rejectUnsupportedSystemPromptOptions(actionCommand);
    rejectUnsupportedProfileOption(actionCommand);
    activeProfile = inheritProfileOption(actionCommand);
    setSelectedTuiCliProfile(activeProfile);
    activeLane = (options.resolveLane ?? resolveTuiManagedBackendLane)(
      program.opts<{ lane?: string }>().lane,
    );
  });
  program.hook('postAction', () => {
    setSelectedTuiCliProfile(undefined);
  });

  applyProfileCliOption(
    program
      .command('init')
      .description('Analyze the codebase and generate AGENTS.md with the Runtime init Skill'),
  )
    .argument('[directory]', 'project directory', '.')
    // Session Project resolution only accepts absolute workspace paths, so the
    // default '.' and any relative directory must be resolved at the CLI boundary.
    .action((directory: string) =>
      options.launchTui(withLane({ initialPrompt: '/init', workspaceDir: resolve(directory) })),
    );

  const exec = program.command('exec').description('Run one prompt without starting the TUI');
  applyExecCliContract(exec, { exposeAdvisor: options.exposeAdvisor }).action(
    (prompt: string | undefined, commandOptions: RawTuiExecOptions) => {
      const resolved = inheritSystemPromptOptions(exec, commandOptions);
      return activeLane
        ? options.runExec(prompt, resolved, activeLane)
        : options.runExec(prompt, resolved);
    },
  );
  applyExecReviewCliContract(
    exec.command('review').description('Review staged, unstaged, and untracked local changes'),
  ).action((_commandOptions: RawTuiExecOptions, command: Command) => {
    const reviewOptions = inheritSystemPromptOptions(
      command,
      resolveExecReviewOptions(exec, command),
    );
    return activeLane
      ? options.runExec(undefined, reviewOptions, activeLane)
      : options.runExec(undefined, reviewOptions);
  });

  const acp = applyAcpCliContract(
    program
      .command('acp')
      .description('Run MiniMax Code as an Agent Client Protocol server over stdio'),
  ).action((commandOptions: RawTuiAcpOptions, command: Command) => {
    const runAcp = requireAcpRunner(options);
    const systemPromptOverrides = resolveSystemPromptOverrides(
      inheritSystemPromptOptions(command, commandOptions),
    );
    const ptc = inheritPtcOption(command, commandOptions);
    if (commandOptions.config !== undefined) {
      return runAcp(activeLane, systemPromptOverrides, ptc, activeProfile, commandOptions.config);
    }
    if (activeProfile !== undefined) {
      return runAcp(activeLane, systemPromptOverrides, ptc, activeProfile);
    }
    if (ptc !== undefined) return runAcp(activeLane, systemPromptOverrides, ptc);
    if (systemPromptOverrides) return runAcp(activeLane, systemPromptOverrides);
    return activeLane ? runAcp(activeLane) : runAcp();
  });

  applyProfileCliOption(
    acp.command('login').description('Sign in to use MiniMax Code Agent features'),
  )
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .option('--no-browser', 'print the authorization URL without opening a browser')
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion; browser?: boolean }) =>
      options.runLogin(commandOptions.region, commandOptions.browser !== false),
    );

  applyProfileCliOption(
    program.command('login').description('Sign in to use MiniMax Code Agent features'),
  )
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .option('--no-browser', 'print the authorization URL without opening a browser')
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion; browser?: boolean }) =>
      options.runLogin(commandOptions.region, commandOptions.browser !== false, {
        lane: activeLane,
      }),
    );

  applyProfileCliOption(
    program.command('logout').description('Sign out of the MiniMax account used by this CLI'),
  )
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion }) => options.runLogout(commandOptions.region));

  program
    .command('update')
    .description('Check for and install a Minimax Code update')
    .allowExcessArguments(false)
    .action(options.runUpdate);

  const telemetry = program
    .command('telemetry')
    .description('Inspect anonymous TUI usage reporting');

  telemetry
    .command('status')
    .description('Show whether usage reporting is enabled and why')
    .allowExcessArguments(false)
    .action(() => requireTelemetryRunner(options)('status'));

  telemetry
    .command('preview')
    .description('Show a representative decoded request without sending it')
    .allowExcessArguments(false)
    .action(() => requireTelemetryRunner(options)('preview'));

  const provider = program
    .command('provider')
    .description('Manage model providers and API keys')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/provider' })));

  provider
    .command('list')
    .description('List configured providers')
    .option('--json', 'print a JSON document')
    .action((commandOptions: { json?: boolean }) =>
      runProvider({ action: 'list', json: commandOptions.json }),
    );

  provider
    .command('add')
    .description('Add a custom provider')
    .requiredOption('--name <name>', 'provider display name')
    .requiredOption('--base-url <url>', 'provider API base URL')
    .option(
      '--api-format <format>',
      MCODE_PROVIDER_API_FORMATS.join(', '),
      parseApiFormat,
      'anthropic-messages',
    )
    .option('--model <id>', 'model ID (repeatable)', collectOptionValue, [])
    .option('--api-key-env <name>', 'environment variable containing the API key')
    .option(
      '--context-limit <tokens>',
      'context limit for every listed model',
      parsePositiveSafeInteger,
    )
    .option(
      '--output-limit <tokens>',
      'output limit for every listed model',
      parsePositiveSafeInteger,
    )
    .option('--support-image', 'declare image input support for every listed model')
    .option('--use', 'test the first model, then save and select it as the default')
    .action(
      (commandOptions: {
        name: string;
        baseUrl: string;
        apiFormat: McodeProviderApiFormat;
        model: string[];
        contextLimit?: number;
        outputLimit?: number;
        supportImage?: boolean;
        apiKeyEnv?: string;
        use?: boolean;
      }) => {
        if (commandOptions.model.length === 0) {
          throw new Error('At least one --model <id> is required.');
        }
        return runProvider({
          action: 'add',
          name: commandOptions.name,
          baseUrl: commandOptions.baseUrl,
          apiFormat: commandOptions.apiFormat,
          models: commandOptions.model,
          contextLimit: commandOptions.contextLimit,
          outputLimit: commandOptions.outputLimit,
          supportImage: commandOptions.supportImage,
          apiKeyEnv: commandOptions.apiKeyEnv,
          saveAndUse: commandOptions.use,
        });
      },
    );

  provider
    .command('remove')
    .description('Remove a custom provider')
    .argument('<provider-id>', 'custom_provider:<id>')
    .option('--yes', 'confirm removal')
    .action((providerId: string, commandOptions: { yes?: boolean }) =>
      runProvider({
        action: 'remove',
        providerId,
        confirmed: Boolean(commandOptions.yes),
      }),
    );

  provider
    .command('test')
    .description('Test a provider or one configured model')
    .argument('<provider-id>', 'provider id')
    .option('--model <id>', 'test one model')
    .option('--json', 'print a JSON document')
    .action((providerId: string, commandOptions: { model?: string; json?: boolean }) =>
      runProvider({
        action: 'test',
        providerId,
        modelId: commandOptions.model,
        json: commandOptions.json,
      }),
    );

  provider
    .command('use')
    .description('Choose the MiniMax credential source')
    .argument('<source>', 'token-plan or api-key', parseProviderSource)
    .action((source: 'token_plan' | 'minimax_api_key') => runProvider({ action: 'use', source }));

  provider
    .command('set-minimax-key')
    .description('Save and use a MiniMax API key')
    .option('--api-key-env <name>', 'environment variable containing the API key')
    .action((commandOptions: { apiKeyEnv?: string }) =>
      runProvider({
        action: 'set-minimax-key',
        apiKeyEnv: commandOptions.apiKeyEnv,
      }),
    );

  const plugin = program
    .command('plugin')
    .description('Manage MiniMax Code Plugins')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/plugins' })));

  plugin
    .command('list')
    .description('List installed or available Plugins')
    .option('-m, --marketplace <marketplace>', PLUGIN_MARKETPLACE_HELP, parsePluginMarketplace)
    .option('--available', 'include uninstalled Plugins')
    .option('--json', 'print a JSON document')
    .action(
      (commandOptions: {
        marketplace?: McodePluginMarketplace;
        available?: boolean;
        json?: boolean;
      }) =>
        runPlugin({
          action: 'list',
          marketplace: commandOptions.marketplace,
          available: commandOptions.available,
          json: commandOptions.json,
        }),
    );

  for (const action of ['add', 'remove', 'enable', 'disable'] as const) {
    plugin
      .command(action)
      .description(`${pluginActionLabel(action)} a Plugin`)
      .argument('<plugin[@marketplace]>', 'Plugin selector')
      .option('-m, --marketplace <marketplace>', PLUGIN_MARKETPLACE_HELP, parsePluginMarketplace)
      .option('--json', 'print a JSON document')
      .action(
        (
          selector: string,
          commandOptions: { marketplace?: McodePluginMarketplace; json?: boolean },
        ) =>
          runPlugin({
            action,
            selector,
            marketplace: commandOptions.marketplace,
            json: commandOptions.json,
          }),
      );
  }

  const marketplace = plugin.command('marketplace').description('Manage Plugin marketplaces');

  marketplace
    .command('list')
    .description('List Plugin marketplaces')
    .option('--json', 'print a JSON document')
    .action((commandOptions: { json?: boolean }) =>
      runPlugin({ action: 'marketplace-list', json: commandOptions.json }),
    );

  marketplace
    .command('add')
    .description('Add a Plugin marketplace from a Git repository or local folder')
    .argument(
      '<source>',
      'owner/repo[@ref], Git URL, or local folder path',
      requiredText('a marketplace source'),
    )
    .option('--ref <ref>', 'Git branch, tag, or commit', requiredText('a Git ref'))
    .option('--sparse <path...>', 'sparse-checkout paths in the repository', collectSparsePath, [])
    .option('--json', 'print a JSON document')
    .action((source: string, commandOptions: { ref?: string; sparse: string[]; json?: boolean }) =>
      runPlugin({
        action: 'marketplace-add',
        source,
        ref: commandOptions.ref,
        ...(commandOptions.sparse.length ? { sparsePaths: commandOptions.sparse } : {}),
        json: commandOptions.json,
      }),
    );

  marketplace
    .command('refresh')
    .alias('upgrade')
    .description('Refresh Plugin marketplace catalogs; all of them when no name is given')
    .argument('[name]', 'marketplace name', parsePluginMarketplace)
    .option('--json', 'print a JSON document')
    .action((name: McodePluginMarketplace | undefined, commandOptions: { json?: boolean }) =>
      runPlugin({ action: 'marketplace-refresh', name, json: commandOptions.json }),
    );

  marketplace
    .command('remove')
    .description('Remove a Plugin marketplace and uninstall its Plugins')
    .argument('<name>', 'marketplace name', parsePluginMarketplace)
    .option('--yes', 'confirm removal and uninstalling its Plugins')
    .option('--json', 'print a JSON document')
    .action((name: McodePluginMarketplace, commandOptions: { yes?: boolean; json?: boolean }) =>
      runPlugin({
        action: 'marketplace-remove',
        name,
        confirmed: Boolean(commandOptions.yes),
        json: commandOptions.json,
      }),
    );

  const mcp = program
    .command('mcp')
    .description('Manage MCP server authorization')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/mcp' })));

  mcp
    .command('login')
    .description('Authorize a remote MCP server in the browser')
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--plugin <plugin[@marketplace]>',
      'server provided by a local (custom) Plugin; official Plugin servers need no OAuth',
      parseMcpPluginSelector,
    )
    .option('--project [dir]', "server from a project's .mcp.json (default: current directory)")
    .option('--no-browser', 'print the sign-in address and paste the redirect URL')
    .option('--client-secret', 'enter a client secret first; input is hidden (user servers only)')
    .allowExcessArguments(false)
    .action(
      (
        name: string,
        commandOptions: McpTargetOptions & { browser?: boolean; clientSecret?: boolean },
      ) =>
        runMcp({
          action: 'login',
          ...mcpTarget(name, commandOptions),
          openBrowser: commandOptions.browser !== false,
          setClientSecret: Boolean(commandOptions.clientSecret),
        }),
    );

  mcp
    .command('logout')
    .description('Remove the stored authorization for a remote MCP server')
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--plugin <plugin[@marketplace]>',
      'server provided by a local (custom) Plugin; official Plugin servers need no OAuth',
      parseMcpPluginSelector,
    )
    .option('--project [dir]', "server from a project's .mcp.json (default: current directory)")
    .allowExcessArguments(false)
    .action((name: string, commandOptions: McpTargetOptions) =>
      runMcp({ action: 'logout', ...mcpTarget(name, commandOptions) }),
    );

  mcp
    .command('approve')
    .description("Approve a project's .mcp.json server for this local profile")
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--project [dir]',
      'project directory containing .mcp.json (default: current directory)',
    )
    .option('--yes', 'confirm approval without an interactive prompt')
    .allowExcessArguments(false)
    .action((name: string, commandOptions: { project?: string | true; yes?: boolean }) =>
      runMcp({
        action: 'approve',
        serverName: name,
        projectDir: resolveProjectDirOption(commandOptions.project),
        confirmed: Boolean(commandOptions.yes),
      }),
    );

  mcp
    .command('revoke')
    .alias('deny')
    .description("Revoke local approval for a project's .mcp.json server")
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--project [dir]',
      'project directory containing .mcp.json (default: current directory)',
    )
    .allowExcessArguments(false)
    .action((name: string, commandOptions: { project?: string | true }) =>
      runMcp({
        action: 'revoke',
        serverName: name,
        projectDir: resolveProjectDirOption(commandOptions.project),
      }),
    );

  mcp
    .command('list')
    .description("List a project's .mcp.json servers and their local approval status")
    .option(
      '--project [dir]',
      'project directory containing .mcp.json (default: current directory)',
    )
    .allowExcessArguments(false)
    .action((commandOptions: { project?: string | true }) =>
      runMcp({
        action: 'list',
        projectDir: resolveProjectDirOption(commandOptions.project),
      }),
    );

  for (const groupName of ['provider', 'plugin', 'mcp'] as const) {
    const group = program.commands.find((candidate) => candidate.name() === groupName);
    if (group) applyProfileToCommandTree(group);
  }

  const contributionRegistry = new TuiContributionRegistry<TuiCliCommandContribution>();
  contributionRegistry.registerAll(options.commandContributions ?? []);
  for (const contribution of contributionRegistry.freeze()) {
    if (program.commands.some((command) => command.name() === contribution.name)) {
      throw new Error(`Duplicate CLI command name: ${contribution.name}`);
    }
    contribution.register(program, options);
  }

  return program;
}

function applyProfileToCommandTree(command: Command): void {
  if (!command.options.some((option) => option.attributeName() === 'profile')) {
    applyProfileCliOption(command);
  }
  for (const child of command.commands) {
    applyProfileToCommandTree(child);
  }
}

function resolveExecReviewOptions(exec: Command, review: Command): RawTuiExecOptions {
  const options: RawTuiExecOptions = { ...review.opts<RawTuiExecOptions>(), review: true };
  const supportedOptions = new Set(review.options.map((option) => option.attributeName()));
  for (const option of exec.options) {
    const name = option.attributeName();
    if (exec.getOptionValueSource(name) !== 'cli') continue;
    if (!supportedOptions.has(name)) {
      review.error(
        `error: option '${passedFlag(exec, option)}' is not supported by 'exec review'`,
        { code: 'commander.unknownOption' },
      );
    }
    // Prompt flags are resolved per slot by inheritSystemPromptOptions.
    if (SYSTEM_PROMPT_OPTION_NAMES.has(name)) continue;
    // Child defaults must not mask explicit parent options, especially permissions.
    if (review.getOptionValueSource(name) !== 'cli') {
      Object.assign(options, { [name]: exec.getOptionValue(name) });
    }
  }
  return options;
}

/**
 * The flag the user typed for `option`'s value. A `--x` / `--no-x` pair shares one attribute, so
 * the first of the two found would otherwise name the flag the user did not pass.
 */
function passedFlag(command: Command, option: Option): string | undefined {
  const value = command.getOptionValue(option.attributeName());
  const passed = command.options.find(
    (candidate) =>
      candidate.attributeName() === option.attributeName() &&
      candidate.negate === (value === false),
  );
  return (passed ?? option).long;
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseLoginRegion(value: string): MavisRegion {
  if (value === 'cn') return 'cn';
  if (value === 'global') return 'en';
  throw new InvalidArgumentError('expected "cn" or "global"');
}

function parseApiFormat(value: string): McodeProviderApiFormat {
  if (isModelProviderApiFormat(value)) return value;
  throw new InvalidArgumentError(`expected one of: ${MCODE_PROVIDER_API_FORMATS.join(', ')}`);
}

function parseProviderSource(value: string): 'token_plan' | 'minimax_api_key' {
  if (value === 'token-plan') return 'token_plan';
  if (value === 'api-key') return 'minimax_api_key';
  throw new InvalidArgumentError('expected "token-plan" or "api-key"');
}

function parsePluginMarketplace(value: string): McodePluginMarketplace {
  const marketplace = normalizeMcodePluginMarketplace(value);
  if (marketplace) return marketplace;
  throw new InvalidArgumentError(
    'expected "official", "local", or a marketplace name (lowercase letters, digits, ".", "_", "-")',
  );
}

interface McpTargetOptions {
  readonly plugin?: McodeMcpPluginSelector;
  readonly project?: string | true;
}

function mcpTarget(
  serverName: string,
  commandOptions: McpTargetOptions,
): { serverName: string; plugin?: McodeMcpPluginSelector; projectDir?: string } {
  if (commandOptions.plugin && commandOptions.project !== undefined) {
    throw new Error('Use either --plugin or --project, not both.');
  }
  return {
    serverName,
    ...(commandOptions.plugin ? { plugin: commandOptions.plugin } : {}),
    // Resolved here like `mcode init`: relative paths follow the invoking directory.
    ...(commandOptions.project !== undefined
      ? { projectDir: resolveProjectDirOption(commandOptions.project) }
      : {}),
  };
}

function resolveProjectDirOption(project?: string | true): string {
  return resolve(project === undefined || project === true ? '.' : project);
}

function parseMcpPluginSelector(value: string): McodeMcpPluginSelector {
  const parsed = parsePluginSelector(value);
  if (!parsed.name) throw new InvalidArgumentError('expected <plugin> or <plugin>@<marketplace>');
  if (parsed.marketplace === undefined) return { name: parsed.name };
  return { name: parsed.name, marketplace: parsePluginMarketplace(parsed.marketplace) };
}

function requiredText(label: string): (value: string) => string {
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) throw new InvalidArgumentError(`expected ${label}`);
    return trimmed;
  };
}

function collectSparsePath(value: string, previous: string[]): string[] {
  return [...previous, requiredText('a sparse-checkout path')(value)];
}

function pluginActionLabel(action: 'add' | 'remove' | 'enable' | 'disable'): string {
  if (action === 'add') return 'Install';
  if (action === 'remove') return 'Uninstall';
  return action === 'enable' ? 'Enable' : 'Disable';
}

function requireProviderRunner(options: CreateTuiProgramOptions) {
  if (!options.runProvider) throw new Error('Provider management is unavailable.');
  return options.runProvider;
}

function requirePluginRunner(options: CreateTuiProgramOptions) {
  if (!options.runPlugin) throw new Error('Plugin management is unavailable.');
  return options.runPlugin;
}

function requireMcpRunner(options: CreateTuiProgramOptions) {
  if (!options.runMcp) throw new Error('MCP management is unavailable.');
  return options.runMcp;
}

function requireAcpRunner(options: CreateTuiProgramOptions) {
  if (!options.runAcp) throw new Error('ACP server is unavailable.');
  return options.runAcp;
}

function requireTelemetryRunner(options: CreateTuiProgramOptions) {
  if (!options.runTelemetry) throw new Error('Telemetry inspection is unavailable.');
  return options.runTelemetry;
}

function parsePositiveSafeInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new InvalidArgumentError('expected a positive safe integer');
  }
  return number;
}
