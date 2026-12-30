import { labelAssistantTargets } from '@mavis/shared/bunny-assistant-targets';
import type {
  BunnyExternalAssistant,
  ManageBunnyExternalAssistantReq,
  ManageBunnyExternalAssistantResp,
} from '@mavis/protocol/local';
import {
  deleteBunnySetting,
  readBunnySetting,
  writeBunnySetting,
} from '../../infra/db/bunny-store.js';
import { HarnessError, type HarnessOptions } from './contracts.js';
import {
  acpCommand,
  assistantFor,
  detected,
  supportedHere,
  verifyAssistant,
  type Assistant,
  type BuiltinAssistant,
} from './drivers/catalog.js';
import { tmpdir } from 'node:os';
import {
  type LocalAcp,
  isLocalAcp,
  localCommands,
  parseCommand,
  readEnvironment,
  removeLocal,
  saveLocal,
} from './drivers/custom-acp.js';
import { testAcp } from './drivers/acp.js';
import { localLaunch, resolveAcp, scanAcp } from './drivers/discovery.js';
import { probeLocal } from './drivers/cli.js';
import { authCommand, authStatus, QrLogin } from './drivers/auth.js';
import { manageAdapter } from './drivers/bundled.js';
import { installDriver } from './drivers/install.js';
import { AssistantMarketplace } from './marketplace.js';

const key = (id: string) => `bunny.externalHarness.disabled.${id}`;

export class Connections {
  private cache?: { time: number; views: BunnyExternalAssistant[] };
  // 目标只用于提示模型。设置页的登录状态过期不代表目标改变，发送前仍重新探测并确认。
  private readonly targets = new Map<string, { target_ref: string; name: string }[]>();
  private readonly logins = new Map<string, QrLogin>();
  private readonly lastResult = new Map<string, string>();

  // 仅记录当前进程里的验证结果。一次普通刷新不能推翻已知的登录失败。
  recordAttempt(pluginId: string, result?: string) {
    if (result) this.lastResult.set(pluginId, result);
    else this.lastResult.delete(pluginId);
    this.cache = undefined;
  }

  // 持久状态归插件，CLI 和设置页重配后以同一份凭据为准。先移除模型可见的旧目标。
  invalidateTarget(pluginId: string, ref: string) {
    this.cache = undefined;
    const remaining = this.targets.get(pluginId)?.filter((target) => target.target_ref !== ref);
    if (remaining?.length) this.targets.set(pluginId, remaining);
    else this.targets.delete(pluginId);
  }

  private readonly controllers = new Map<string, AbortController>();
  private readonly installs = new Map<string, Promise<void>>();

  readonly marketplace: AssistantMarketplace;

  constructor(private readonly options: HarnessOptions) {
    this.marketplace = new AssistantMarketplace(options);
    this.marketplace.warm();
  }

  close() {
    this.cache = undefined;
    this.lastResult.clear();
    this.targets.clear();
    for (const login of this.logins.values()) login.close();
    this.logins.clear();
    for (const group of this.controllers.values()) group.abort(new HarnessError('disabled'));
    this.controllers.clear();
  }

  stop(pluginId: string) {
    this.targets.delete(pluginId);
    this.controllers.get(pluginId)?.abort(new HarnessError('disabled'));
    this.controllers.delete(pluginId);
    this.lastResult.delete(pluginId);
    this.cache = undefined;
    this.logins.get(pluginId)?.close();
    this.logins.delete(pluginId);
  }

  // 停用只取消这个助手在本机的运行和等待。重新启用后，新请求使用新的信号。
  operationSignal(pluginId: string, parent?: AbortSignal) {
    let group = this.controllers.get(pluginId);
    if (!group) {
      group = new AbortController();
      this.controllers.set(pluginId, group);
    }
    return parent ? AbortSignal.any([parent, group.signal]) : group.signal;
  }

  enabledLocally(pluginId: string) {
    return !readBunnySetting<boolean>(this.options.bunnyDb, key(pluginId));
  }

  available(pluginId: string) {
    return this.marketplace.has(pluginId) && this.enabledLocally(pluginId);
  }

  private pluginDisabled(pluginId: string) {
    return !isLocalAcp(pluginId) && this.options.plugin.isOfficialPluginDisabled?.(pluginId);
  }

  reminderEntries() {
    return this.marketplace.reminderList().flatMap((spec) => {
      const { pluginId } = spec;
      const installed = isLocalAcp(pluginId) || !!this.options.plugin.effectivePluginTier(pluginId);
      const enabled = this.enabledLocally(pluginId) && !this.pluginDisabled(pluginId);
      if (!enabled || !installed || !spec.capabilities.some((c) => c === 'per_request'))
        this.targets.delete(pluginId);
      if (!enabled || !supportedHere(spec)) return [];
      return [{ spec, installed, targets: this.targets.get(pluginId) }];
    });
  }

  private async settingsSnapshot() {
    const cache = this.cache;
    const recent = cache && this.options.nowMs() - cache.time < 30_000 ? cache.views : [];
    return Promise.all(
      this.marketplace
        .list()
        .filter(supportedHere)
        .map((spec) => {
          const { pluginId, harnessId, name, capabilities, official } = spec;
          if (
            isLocalAcp(pluginId) ||
            this.pluginDisabled(pluginId) ||
            !this.enabledLocally(pluginId)
          )
            return this.probe(spec, false);
          const present = !!this.options.plugin.effectivePluginTier(pluginId);
          const cached = recent.find(
            (a) =>
              a.pluginId === pluginId &&
              a.harnessId === harnessId &&
              a.name === name &&
              a.enabled &&
              (a.status !== 'not_installed') === present,
          );
          if (cached) return cached;
          return {
            pluginId,
            harnessId,
            name,
            capabilities: [...capabilities],
            official,
            enabled: true,
            status: present ? 'unchecked' : 'not_installed',
          } as BunnyExternalAssistant;
        }),
    );
  }

  async list(refresh = false) {
    if (!this.marketplace.active()) return { enabled: false, assistants: [] };
    const time = this.options.nowMs();
    await this.options.plugin.waitUntilReady?.();
    // 本机助手无需访问插件市场。市场离线时仍允许打开设置和手动接入。
    try {
      await this.marketplace.load();
    } catch {
      // 保留已加载的市场条目；派活时仍要重新校验。
    }
    // 设置页先读包含停用项的列表。登录状态和 Bot 配置由刷新请求补上。
    if (!refresh) return { enabled: true, assistants: await this.settingsSnapshot() };
    const views = await Promise.all(this.marketplace.list().map((spec) => this.probe(spec, false)));
    this.cache = { views, time };
    return {
      enabled: true,
      assistants: views.filter((view) => this.marketplace.has(view.pluginId)),
    };
  }

  async probe(spec: Assistant, verify: boolean): Promise<BunnyExternalAssistant> {
    const { pluginId, harnessId, name, official, capabilities } = spec;
    const view: BunnyExternalAssistant = {
      pluginId,
      harnessId,
      name,
      official,
      capabilities: [...capabilities],
      customAcp: isLocalAcp(pluginId) || undefined,
      enabled: this.available(spec.pluginId),
      status: 'unavailable',
    };
    if (!supportedHere(spec)) return { ...view, reason: 'unsupported_platform' };
    if (this.pluginDisabled(pluginId))
      return { ...view, enabled: false, reason: 'plugin_disabled' };
    // 插件卸载后仍保留 Bunny 的停用偏好，不能据此判断已安装。
    if (!view.enabled) return this.disabledStatus(view);
    try {
      verifyAssistant(this.options, spec);
      view.detected = await detected(spec, this.options.dataDir);
      if (view.customAcp) return this.localStatus(view);
      if (spec.capabilities.some((c) => c === 'per_request'))
        return await this.probeTargets(view, spec);
      if ('builtin' in spec) return await this.probeBuiltin(view, spec);
      return await this.probeAcp(view, spec, verify);
    } catch (error) {
      return this.probeFailure(view, error);
    }
  }

  private disabledStatus(view: BunnyExternalAssistant): BunnyExternalAssistant {
    if (!view.customAcp && !this.options.plugin.effectivePluginTier(view.pluginId))
      return { ...view, status: 'not_installed', reason: 'disabled' };
    return { ...view, reason: 'disabled' };
  }

  private localStatus(view: BunnyExternalAssistant): BunnyExternalAssistant {
    if (!view.detected) throw new HarnessError('cli_missing');
    const last = this.lastResult.get(view.pluginId);
    if (last === 'ready') return { ...view, status: 'ready' };
    if (last) throw new HarnessError(last);
    return { ...view, status: 'unchecked', reason: 'login_unverified' };
  }

  private async probeBuiltin(
    view: BunnyExternalAssistant,
    spec: BuiltinAssistant,
  ): Promise<BunnyExternalAssistant> {
    if (!view.detected)
      return {
        ...view,
        reason: view.capabilities?.includes('desktop_required') ? 'app_missing' : 'cli_missing',
      };
    const status = await probeLocal(spec);
    const last = this.lastResult.get(view.pluginId);
    if (status === 'ready' || last === 'ready') return { ...view, status: 'ready' };
    if (last) return this.probeFailure(view, new HarnessError(last));
    return { ...view, status, reason: 'login_unverified' };
  }

  private async probeAcp(
    view: BunnyExternalAssistant,
    spec: Exclude<Assistant, BuiltinAssistant>,
    verify: boolean,
  ): Promise<BunnyExternalAssistant> {
    const command = await this.installedCommand(spec);
    if (!command) return { ...view, status: 'needs_setup', reason: 'driver_missing' };
    const last = this.lastResult.get(spec.pluginId);
    if (!verify && (last === 'cli_login' || last === 'cli_account'))
      return this.probeFailure(view, new HarnessError(last));
    const status = await authStatus(spec, command, verify);
    if (verify) this.clearFailedAttempt(spec.pluginId);
    if (status === 'unchecked') {
      if (last === 'ready') return { ...view, status: 'ready' };
      if (last && !verify) return this.probeFailure(view, new HarnessError(last));
      return { ...view, status, reason: 'login_unverified' };
    }
    return this.loginStatus(view, status, verify);
  }

  private async installedCommand(spec: Exclude<Assistant, BuiltinAssistant>) {
    try {
      return await acpCommand(this.options.dataDir, spec);
    } catch (error) {
      if (
        error instanceof HarnessError &&
        error.code === 'driver_mismatch' &&
        spec.manifest?.driver.preferred.artifact.kind === 'pinned_package'
      )
        throw new HarnessError('driver_corrupt');
      throw error;
    }
  }

  private loginStatus(view: BunnyExternalAssistant, status: string, verify: boolean) {
    if (view.capabilities?.includes('login_qr')) {
      if (verify && (status === 'needs_auth' || status === 'ready'))
        this.recordAttempt(view.pluginId, status === 'needs_auth' ? 'needs_auth' : undefined);
      if (status === 'ready' && this.lastResult.get(view.pluginId) === 'needs_auth')
        return { ...view, status: 'needs_auth' };
    }
    return { ...view, status };
  }

  private probeFailure(view: BunnyExternalAssistant, error: unknown): BunnyExternalAssistant {
    const reason = error instanceof HarnessError ? error.code : 'unavailable';
    if (['not_installed', 'cli_login', 'cli_account', 'bridge_unavailable'].includes(reason))
      this.targets.delete(view.pluginId);
    if (reason === 'not_installed') return { ...view, status: reason };
    if (reason === 'cli_login') return { ...view, status: 'needs_auth', reason };
    if (reason === 'cli_model' || reason === 'cli_account' || reason === 'driver_corrupt')
      return { ...view, status: 'needs_setup', reason };
    return { ...view, reason };
  }

  private async probeTargets(
    view: BunnyExternalAssistant,
    spec: Assistant,
  ): Promise<BunnyExternalAssistant> {
    if (!view.detected) {
      this.targets.delete(spec.pluginId);
      return { ...view, reason: 'app_missing' };
    }
    const signal = this.operationSignal(spec.pluginId);
    const { targets = [] } = await manageAdapter(this.options, spec, { action: 'probe' });
    signal.throwIfAborted();
    const configured = labelAssistantTargets(targets)
      .filter((t) => t.configured)
      .map((t) => ({ target_ref: t.ref, name: t.name }))
      .sort((a, b) => a.target_ref.localeCompare(b.target_ref));
    if (configured.length) this.targets.set(spec.pluginId, configured);
    else this.targets.delete(spec.pluginId);
    if (!targets.length) return { ...view, status: 'needs_setup', reason: 'no_bots' };
    return {
      ...view,
      targets,
      status: configured.length ? 'ready' : 'needs_setup',
    };
  }

  private async install(spec: Assistant) {
    const { pluginId } = spec;
    const existing = this.installs.get(pluginId);
    if (existing) return existing;
    const job = installDriver(this.options, spec);
    this.installs.set(pluginId, job);
    try {
      await job;
    } finally {
      this.installs.delete(pluginId);
    }
  }

  private async configure(spec: Assistant, input: ManageBunnyExternalAssistantReq) {
    if (!input.targetRef || input.secret === undefined || input.secret.length > 8192)
      throw new HarnessError('invalid_webhook');
    const clearing = input.secret === '';
    const result = await manageAdapter(this.options, spec, {
      action: 'configure',
      targetRef: input.targetRef,
      secret: input.secret,
    });
    if (clearing ? result.configured : !result.configured)
      throw new HarnessError('invalid_webhook');
  }

  private async startLogin(spec: Assistant, signal: AbortSignal) {
    if (spec.driver !== 'acp' || 'builtin' in spec) throw new HarnessError('invalid_action');
    const command = await acpCommand(this.options.dataDir, spec);
    signal.throwIfAborted();
    if (!command) throw new HarnessError('driver_missing');
    const login = spec.manifest?.driver.preferred.login;
    if (!login) throw new HarnessError('invalid_action');
    if (login.kind === 'terminal') {
      const cli = await authCommand(command, login.kind);
      signal.throwIfAborted();
      if (!cli) throw new HarnessError('cli_missing');
      return {
        loginExecutable: cli.file,
        loginArgs: [...cli.args, ...login.start],
        loginAsNode: Boolean(
          process.versions.electron && cli.file === process.execPath && cli.args.length,
        ),
      };
    }
    const qr = this.logins.get(spec.pluginId) ?? new QrLogin();
    this.logins.set(spec.pluginId, qr);
    const qrPngBase64 = await qr.start(command, login.start, signal);
    signal.throwIfAborted();
    this.recordAttempt(spec.pluginId);
    return { qrPngBase64 };
  }

  private clearFailedAttempt(id: string) {
    if (this.lastResult.get(id) !== 'ready') this.recordAttempt(id);
  }

  private async setup(
    spec: Assistant,
    input: ManageBunnyExternalAssistantReq,
    signal: AbortSignal,
  ) {
    if (!this.available(spec.pluginId)) throw new HarnessError('disabled');
    verifyAssistant(this.options, spec);
    const { action } = input;
    if ('local' in spec && spec.local) {
      return this.verifyLocal(spec.local, action, signal);
    }
    if (action === 'install') await this.install(spec);
    else if (action === 'login') return this.startLogin(spec, signal);
    else if (action === 'configure' && spec.capabilities.some((c) => c === 'per_request')) {
      await this.configure(spec, input);
    } else if (action !== 'verify') throw new HarnessError('invalid_action');
    else if ('builtin' in spec) this.clearFailedAttempt(spec.pluginId);
    return undefined;
  }

  private async verifyLocal(local: LocalAcp, action: string, signal: AbortSignal) {
    if (action !== 'verify') throw new HarnessError('invalid_action');
    try {
      await testAcp(await localLaunch(local, await readEnvironment(local)), tmpdir(), signal);
      this.recordAttempt(local.id, 'ready');
    } catch (error) {
      signal.throwIfAborted();
      this.recordAttempt(local.id, error instanceof HarnessError ? error.code : 'acp_failed');
    }
  }

  async custom(input: ManageBunnyExternalAssistantReq): Promise<ManageBunnyExternalAssistantResp> {
    if (!this.marketplace.active()) throw new HarnessError('disabled');
    const { action, pluginId } = input;
    if (action === 'scan_acp') return { acpCandidates: await scanAcp() };
    if (action !== 'add_acp') throw new HarnessError('invalid_action');
    const { config, env } = parseCommand(input.acpCommand, input.secret);
    if (localCommands(this.options).some((c) => c.name.toLowerCase() === config.name.toLowerCase()))
      throw new HarnessError('acp_duplicate');
    const signal = this.operationSignal(pluginId);
    config.command = await resolveAcp(config.command);
    const resume = await testAcp(await localLaunch(config, env), tmpdir(), signal);
    const id = await saveLocal(this.options, { ...config, resume }, env, signal);
    this.recordAttempt(id, 'ready');
    return { assistant: await this.probe(assistantFor(this.options, id), false) };
  }

  async manage(input: ManageBunnyExternalAssistantReq): Promise<ManageBunnyExternalAssistantResp> {
    const { action, pluginId } = input;
    const spec = assistantFor(this.options, pluginId);
    if (action === 'remove_acp' && isLocalAcp(pluginId)) {
      writeBunnySetting(this.options.bunnyDb, key(pluginId), true);
      const result = await removeLocal(this.options, pluginId);
      deleteBunnySetting(this.options.bunnyDb, key(pluginId));
      this.recordAttempt(pluginId);
      return result;
    }
    if (action === 'status') return { assistant: await this.probe(spec, false) };
    this.cache = undefined;
    if (action === 'enable' || action === 'disable') {
      writeBunnySetting(this.options.bunnyDb, key(pluginId), action === 'disable');
    } else {
      const signal = this.operationSignal(pluginId);
      const login = await this.setup(spec, input, signal);
      signal.throwIfAborted();
      if (login) return login;
    }
    this.cache = undefined;
    return { assistant: await this.probe(spec, action === 'verify') };
  }
}
