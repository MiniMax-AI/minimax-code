import { MemoryExecutionLedger } from './execution/ledger.js';
import { MemoryDiagnostics, traceMemoryPort } from './diagnostics.js';
/** Memory V2 生产装配，配置由 @mavis/config 统一解析。 */
import type { MemorySystemAppConfig, MemoryV2ConfigOverrides } from './config.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AppDb } from '../../infra/db/client.js';
import { resolveBuiltinPromptAssetsDir } from '../agent/index.js';
import type { SessionSystemOwner } from '../session-system/index.js';
import { createGlobalMemoryModelCompletion } from './model-call/completion.js';
import {
  computeMemoryModelConfigFingerprint,
  extractProviderKeyFromModelName,
} from './model-call/model-config-guard.js';
import type { MemoryContextCompactorFactory, MemoryModelKind } from './model-call/contracts.js';
import type { LocalModelResolverLike } from '../model-system/index.js';
import type {
  InitializedMemorySystem,
  MemoryRolloutOptions,
  MemorySummaryContext,
} from './contracts.js';
import type { MemoryModelChoice } from './contracts/rollout-contracts.js';
import {
  createMemoryAgentExtension,
  createMemorySessionDeletionHook,
} from './adapters/runtime-bridge.js';
import { resolveMemorySystemConfig, resolveMemoryV2Config } from './config.js';
import { initializeMemorySystem } from './initialize.js';
import { MemoryV2ModelGateway, type MemoryPromptReader } from './adapters/model-gateway.js';
import { SessionMemorySourceAdapter } from './adapters/session-source.js';
import {
  MemorySubscriptionQuota,
  type MemorySubscriptionQuotaOptions,
} from './model-call/memory-quota.js';
import {
  createProductionSessionSystemPort,
  type ProductionSessionSystemPortDeps,
} from './adapters/session-source.production.js';

/** kind 与 `assets/agents/memory-v2-*.md` 的固定对应。 */
const PROMPT_ASSETS: Readonly<Record<MemoryModelKind, string>> = {
  capture: 'memory-v2-extraction.md',
  consolidation: 'memory-v2-consolidation.md',
  migration: 'memory-v2-migration.md',
};

interface ProductionMemorySystemInput {
  /** 整理 Agent 的上下文压缩，由组合根从 Turn 系统注入。 */
  readonly createContextCompactor: MemoryContextCompactorFactory;
  readonly db: AppDb;
  readonly dataDir: string;
  readonly disableLegacyRecall: (agentName: string) => Promise<void>;
  readonly sessions: ProductionSessionSystemPortDeps['sessions'];
  readonly projects: ProductionSessionSystemPortDeps['projects'];
  readonly history: ProductionSessionSystemPortDeps['history'];
  /** 开发版 System Prompt 覆盖关闭记忆时，该会话的召回视为关闭。 */
  readonly memoryRecallOff?: ProductionSessionSystemPortDeps['memoryRecallOff'];
  readonly isCoordinatorAgent?: ProductionSessionSystemPortDeps['isCoordinatorAgent'];
  readonly preparation: Pick<LocalModelResolverLike, 'resolveModel'>;
  /** V2 运行配置；应用侧已合成总开关、版本与功能权限。 */
  readonly appConfig: () => MemoryV2ConfigOverrides;
  /** 当前全局模型，格式为 `provider/model`。 */
  readonly defaultModelName: () => string;
  readonly readPrompt: (assetFileName: string) => Promise<string>;
  readonly nowMs?: () => number;
  readonly quota?: Omit<MemorySubscriptionQuotaOptions, 'nowMs'>;
  /** 正式版上线的一次性处理；只由 Runtime 入口开启，账号档位由 `quota` 读取。 */
  readonly rollout?: Pick<MemoryRolloutOptions, 'disableMemory' | 'setMemoryModel'>;
  /** 可选：读取当前模型/供应商配置指纹，供 Reconciler 配置熔断器感知配置修复。 */
  readonly modelConfigFingerprint?: (kind: 'capture' | 'consolidation') => string;
  /** @internal 测试接缝：替换模型重试退避的等待，集成测试不真实等待。 */
  readonly retrySleep?: Parameters<typeof createGlobalMemoryModelCompletion>[0]['retrySleep'];
}

export function initializeProductionMemoryV2System(
  input: ProductionMemorySystemInput,
): InitializedMemorySystem {
  const nowMs = input.nowMs ?? (() => Date.now());

  const config = () => resolveMemoryV2Config(input.appConfig());
  const execution = new MemoryExecutionLedger(input.db, nowMs);
  const diagnostics = new MemoryDiagnostics({
    dataDir: input.dataDir,
    enabled: () => config().detailedLoggingEnabled,
    nowMs,
  });

  const source = new SessionMemorySourceAdapter(
    createProductionSessionSystemPort({
      sessions: input.sessions,
      projects: input.projects,
      history: input.history,
      nowMs,
      ...(input.memoryRecallOff ? { memoryRecallOff: input.memoryRecallOff } : {}),
      ...(input.isCoordinatorAgent ? { isCoordinatorAgent: input.isCoordinatorAgent } : {}),
    }),
  );

  const readPrompt: MemoryPromptReader = (kind) => input.readPrompt(PROMPT_ASSETS[kind]);

  const quota = input.quota ? new MemorySubscriptionQuota({ ...input.quota, nowMs }) : undefined;
  const model = new MemoryV2ModelGateway({
    readSubscriptionQuota: quota ? (modelName) => quota.read(modelName) : undefined,
    config,
    readPrompt,
    completion: traceMemoryPort(
      diagnostics,
      'completion',
      createGlobalMemoryModelCompletion({
        createContextCompactor: input.createContextCompactor,
        ...(input.retrySleep ? { retrySleep: input.retrySleep } : {}),
        preparation: input.preparation,
        defaultModelName: input.defaultModelName,
        nowMs,
        diagnosticEvent: (event, payload) => diagnostics.event(event, payload),
        modelCalls: execution.modelCalls,
      }),
    ),
  });

  return initializeMemorySystem({
    disableLegacyRecall: input.disableLegacyRecall,
    db: input.db,
    dataDir: input.dataDir,
    source,
    config,
    model,
    diagnostics,
    execution,
    nowMs,
    ...(input.modelConfigFingerprint
      ? { modelConfigFingerprint: input.modelConfigFingerprint }
      : {}),
    ...(input.rollout
      ? {
          rollout: {
            ...(quota ? { readPlan: () => quota.readPlan() } : {}),
            defaultModelName: input.defaultModelName,
            ...input.rollout,
          },
        }
      : {}),
  });
}

async function readMemoryPromptAsset(key: string): Promise<string> {
  const builtinAssetsDir = await resolveBuiltinPromptAssetsDir();
  return readFile(join(builtinAssetsDir, key), 'utf8');
}

/**
 * Runtime 侧入口，入参形状与 `services.ts` 现有装配保持一致。
 *
 * 所属 Runtime 不装配记忆（`enableMemory` 为 false，如 CLI / TUI）时返回 undefined；Memory V2 自身的
 * 读写开关由 §2.3 的 `writeEnabled` / `recallEnabled` 控制，默认关闭。
 */
export function initializeRuntimeMemoryV2System(input: {
  readonly createContextCompactor: MemoryContextCompactorFactory;
  readonly enableMemory: boolean;
  readonly quota?: Omit<MemorySubscriptionQuotaOptions, 'nowMs'>;
  readonly options: {
    readonly db: AppDb;
    readonly dataDir: string;
    readonly compatibility: {
      readonly memoryMigration: {
        disableLegacyRecall(agentName: string): Promise<void>;
        disableMemoryV2?(): Promise<void>;
        setMemoryV2Model?(model: MemoryModelChoice): Promise<void>;
      };
    };
  };
  readonly sessionSystem: Pick<SessionSystemOwner, 'repositories' | 'canonicalHistory'>;
  /**
   * 开发版 System Prompt 覆盖（仅 Electron 宿主）。它对某会话关闭记忆层时，该会话的召回按关闭处理：
   * 摘要从请求撤回，记忆说明与读取工具不再出现。
   */
  readonly promptOverride?: {
    readonly service: {
      decisionFor(session: {
        readonly sessionId: string;
        readonly sessionKind?: string;
        readonly agentName: string;
      }): Promise<{ readonly layers: { readonly memory: boolean } } | undefined>;
    };
  };
  readonly product: {
    readonly preparation: {
      readonly configBuilder: {
        config(): {
          readonly memory?: MemorySystemAppConfig;
          readonly defaultModel?: string;
          readonly minimaxModelSource?: string;
          readonly provider?: unknown;
          readonly minimax_api?: unknown;
          readonly custom_provider?: unknown;
        };
      };
    };
  };
  readonly preparation: LocalModelResolverLike;
  readonly nowMs: () => number;
  readonly isCoordinatorAgent?: ProductionSessionSystemPortDeps['isCoordinatorAgent'];
}): RuntimeMemorySystem | undefined {
  if (!input.enableMemory) return undefined;

  const memory = () => input.product.preparation.configBuilder.config().memory;
  // 沿用配置分支缺失时跳过装配的行为；存在 memory 分支（含 { enabled: false }）时惰性装配，支持运行期经 /config 开启 V2。
  if (!memory()) return undefined;
  const appConfig = () => resolveMemorySystemConfig(memory());
  const { memoryMigration } = input.options.compatibility;
  const disableMemory = memoryMigration.disableMemoryV2?.bind(memoryMigration);
  const setMemoryModel = memoryMigration.setMemoryV2Model?.bind(memoryMigration);

  const system = initializeProductionMemoryV2System({
    createContextCompactor: input.createContextCompactor,
    quota: input.quota,
    rollout: {
      ...(disableMemory ? { disableMemory } : {}),
      ...(setMemoryModel ? { setMemoryModel } : {}),
    },
    disableLegacyRecall: memoryMigration.disableLegacyRecall,
    db: input.options.db,
    dataDir: input.options.dataDir,
    sessions: input.sessionSystem.repositories.sessions,
    projects: input.sessionSystem.repositories.projects,
    history: input.sessionSystem.canonicalHistory,
    ...memoryRecallOffFor(input.promptOverride),
    ...(input.isCoordinatorAgent ? { isCoordinatorAgent: input.isCoordinatorAgent } : {}),
    preparation: input.preparation,
    appConfig,
    defaultModelName: () =>
      input.product.preparation.configBuilder.config().defaultModel ?? 'minimax/MiniMax-M3',
    modelConfigFingerprint: () => {
      const raw = input.product.preparation.configBuilder.config();
      const resolved = resolveMemoryV2Config(appConfig());
      const selectedModel =
        resolved.consolidationModel ?? resolved.captureModel ?? raw.defaultModel;
      const providerKey = extractProviderKeyFromModelName(selectedModel);
      return computeMemoryModelConfigFingerprint({
        modelName: selectedModel,
        runtimeConfig: raw,
        extensionBindingState: providerKey
          ? input.preparation.modelAccessBindingState?.(providerKey)
          : undefined,
      });
    },
    readPrompt: (key) => readMemoryPromptAsset(key),
    nowMs: input.nowMs,
  });

  return {
    ...system,
    // 唤醒与引用记账都由扩展承载（turn_start / after_llm_call，§5.10、§5.7）。
    agentExtension: createMemoryAgentExtension(system.agent, system.turnObserver, input.nowMs),
    // 摘要以隐藏消息放在历史里，由 Turn 系统决定位置与压缩后的补回（§2.5）。
    summaryContext: (sessionId) => system.agent.loadSummaryContext(sessionId),
    sessionDeletion: createMemorySessionDeletionHook(system.governance),
  };
}

/** 覆盖关闭记忆层时把该会话的召回视为关闭；没有覆盖服务时不注入。 */
function memoryRecallOffFor(
  promptOverride: Parameters<typeof initializeRuntimeMemoryV2System>[0]['promptOverride'],
): Pick<ProductionMemorySystemInput, 'memoryRecallOff'> {
  if (!promptOverride) return {};
  return {
    memoryRecallOff: async (session) =>
      (await promptOverride.service.decisionFor(session))?.layers.memory === false,
  };
}

/** 装配结果 + 运行时消费所需的桥接件。 */
export interface RuntimeMemorySystem extends InitializedMemorySystem {
  readonly agentExtension: ReturnType<typeof createMemoryAgentExtension>;
  readonly summaryContext: (sessionId: string) => Promise<MemorySummaryContext>;
  readonly sessionDeletion: ReturnType<typeof createMemorySessionDeletionHook>;
}
