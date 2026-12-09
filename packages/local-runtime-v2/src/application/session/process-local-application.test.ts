import { describe, expect, it, vi } from "vitest";

import type { LocalRuntimeApplication } from "./process-local-application-contract.js";
import { createSessionModelRepair } from "../../service/turn-system/agent-host/preparation/session-model-selection.js";
import type { LocalRuntimeConfig } from "../../service/model-system/index.js";
import { ModelProviderApplication } from "./model-provider-application.js";
import { createProcessLocalApplication } from "./process-local-application.js";

describe("createProcessLocalApplication account and usage", () => {
  it("uses the recovered model route for account login checks while preserving live token presence", async () => {
    const application = createProcessLocalApplication({
      eventBus: { subscribe: vi.fn(() => () => undefined) },
      skills: {} as never,
      plugins: {} as never,
      workspace: {} as never,
      plan: {} as never,
      peripherals: {
        account: {
          getStatus: async () => ({
            selection: {
              providerId: "custom_provider:minimax-legacy-2",
              modelId: "retired",
            },
            provider: {
              id: "custom_provider:minimax-legacy-2",
              authMode: "api-key",
            },
            auth: { tokenPresent: false },
          }),
        },
      } as never,
      modelProvider: {
        application: {
          list: async () => [
            {
              providerId: "minimax",
              modelId: "MiniMax-M3",
              providerKind: "minimax-managed",
              selected: true,
            },
          ],
        } as never,
        providers: { getMinimaxModelSource: () => "token_plan" } as never,
        listProviderPresets: vi.fn(async () => []),
        oauth: { getStatus: vi.fn(), startLogin: vi.fn() } as never,
      },
    });
    await expect(
      application.account?.getStatus({ sessionId: "old-session" }),
    ).resolves.toMatchObject({
      selection: { providerId: "minimax", modelId: "MiniMax-M3" },
      provider: { id: "minimax", authMode: "managed-login" },
      modelSource: "token-plan",
      auth: { tokenPresent: false },
    });
  });
  it("projects committed usage notifications through the process-local boundary", async () => {
    let notify: ((sessionId: string) => void) | undefined;
    const unsubscribe = vi.fn();
    const abortController = new AbortController();
    const application = createProcessLocalApplication({
      eventBus: { subscribe: vi.fn(() => () => undefined) },
      usageCommits: {
        subscribe: (listener) => {
          notify = listener;
          return unsubscribe;
        },
      },
      skills: {} as never,
      plugins: {} as never,
      workspace: {} as never,
      plan: {} as never,
      peripherals: { account: { getStatus: vi.fn() } } as never,
      modelProvider: {
        application: {} as never,
        providers: { getMinimaxModelSource: vi.fn() } as never,
      } as never,
    });

    const iterator = application.usage?.watchCommits(abortController.signal);
    const next = iterator?.next();
    await vi.waitFor(() => expect(notify).toBeTypeOf("function"));
    notify?.("session-1");

    await expect(next).resolves.toEqual({ done: false, value: "session-1" });
    abortController.abort();
    await iterator?.return(undefined);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("reports the builtin MiniMax API-key route as BYOK account access", async () => {
    const getStatus = vi.fn(async () => ({
      selection: { providerId: "minimax", modelId: "MiniMax-M3" },
      provider: { id: "minimax", authMode: "managed-login" },
      auth: { tokenPresent: false },
    }));
    const getMinimaxModelSource = vi.fn(() => "minimax_api_key" as const);
    const application = createProcessLocalApplication({
      eventBus: { subscribe: vi.fn(() => () => undefined) },
      skills: {} as never,
      plugins: {} as never,
      workspace: {} as never,
      plan: {} as never,
      peripherals: { account: { getStatus } } as never,
      modelProvider: {
        application: {} as never,
        providers: { getMinimaxModelSource } as never,
        listProviderPresets: vi.fn(async () => []),
        oauth: { getStatus: vi.fn(), startLogin: vi.fn() } as never,
      },
    });

    await expect(
      application.account?.getStatus({ sessionId: "session-1" }),
    ).resolves.toMatchObject({
      selection: { providerId: "minimax", modelId: "MiniMax-M3" },
      provider: { id: "minimax", authMode: "managed-login" },
      auth: { tokenPresent: false },
      modelSource: "byok",
    });
    expect(getStatus).toHaveBeenCalledWith({ sessionId: "session-1" });
  });
});

describe("createProcessLocalApplication capabilities", () => {
  it("projects the V2 model owner with the other process-local capabilities", async () => {
    const skills = { listSkills: vi.fn(), listRuntimeSkills: vi.fn() };
    const workspace = { git: { getMetadata: vi.fn() } };
    const plugins = {
      refresh: vi.fn(),
      listMarketplacePlugins: vi.fn(),
      listInstalledPlugins: vi.fn(),
      installPlugin: vi.fn(),
      uninstallPlugin: vi.fn(),
      enablePlugin: vi.fn(),
      disablePlugin: vi.fn(),
    };
    const peripherals = {
      mcp: { listLocalMcpServers: vi.fn(), listMcpCapabilities: vi.fn() },
      goals: {
        isEnabled: vi.fn(),
        get: vi.fn(),
        create: vi.fn(),
        patch: vi.fn(),
        clear: vi.fn(),
      },
      questionnaires: { getPending: vi.fn(), reply: vi.fn(), dismiss: vi.fn() },
      permissions: { listPending: vi.fn(), reply: vi.fn() },
      account: { getStatus: vi.fn() },
      diagnostics: { getRuntimeSnapshot: vi.fn() },
      configuration: { getPermissionMode: vi.fn(), setPermissionMode: vi.fn() },
    };
    const modelApplication = {
      list: vi.fn(async () => []),
      select: vi.fn(async () => true),
    };
    const modelProviders = {
      listUserProviders: vi.fn(() => []),
      getMinimaxApiKeyStatus: vi.fn(() => ({ hasApiKey: false })),
      getMinimaxModelSource: vi.fn(() => "token_plan" as const),
      setMinimaxModelSource: vi.fn(async () => "minimax_api_key" as const),
      upsertMinimaxApiKey: vi.fn(),
      createUserProvider: vi.fn(),
      discoverUserModelsCandidate: vi.fn(async () => [{ modelId: "latest" }]),
      saveUserModelProviderCandidate: vi.fn(async () => ({
        ok: true,
        provider: { providerId: "custom_provider:openai" },
      })),
      updateUserProvider: vi.fn(),
      deleteUserProvider: vi.fn(),
      testProvider: vi.fn(async () => ({
        ok: true,
        status: { state: "available" },
      })),
      testModel: vi.fn(async () => ({
        ok: true,
        status: { state: "available" },
      })),
    };
    const listProviderPresets = vi.fn(async () => [
      {
        providerId: "openai",
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiFormat: "openai-responses" as const,
        models: [{ modelId: "gpt-5.6", toolCall: true }],
      },
    ]);
    const oauth = {
      cancelLogin: vi.fn(() => ({
        state: "disconnected" as const,
        providerId: "openai-codex" as const,
      })),
      getStatus: vi.fn(() => ({
        state: "disconnected" as const,
        providerId: "openai-codex" as const,
      })),
      startLogin: vi.fn(async () => ({
        state: "pending" as const,
        providerId: "openai-codex" as const,
        authUrl: "https://auth.example",
      })),
    };

    const application = createProcessLocalApplication({
      eventBus: { subscribe: vi.fn(() => () => undefined) },
      skills: skills as LocalRuntimeApplication["skills"],
      plugins,
      workspace,
      plan: { isEntryEnabled: vi.fn(() => true) },
      peripherals: peripherals as never,
      modelProvider: {
        application: modelApplication as never,
        providers: modelProviders as never,
        listProviderPresets,
        oauth,
      },
    });

    expect(application).not.toHaveProperty("sessions");
    expect(application.skills).toBeDefined();
    await application.skills.listRuntimeSkills({ workspaceDir: "/repo" });
    expect(skills.listRuntimeSkills).toHaveBeenCalledWith({
      workspaceDir: "/repo",
    });
    expect(application.plugins).toBe(plugins);
    expect(application.workspace).toBe(workspace);
    expect(application.goals).toBe(peripherals.goals);
    expect(application.questionnaires).toBe(peripherals.questionnaires);
    expect(application.plan?.isEntryEnabled()).toBe(true);
    expect(application.permissions).toBe(peripherals.permissions);
    await expect(application.models?.list()).resolves.toEqual([]);
    expect(modelApplication.list).toHaveBeenCalledOnce();
    await expect(
      application.modelProviders?.getMiniMaxModelSource(),
    ).resolves.toBe("token_plan");
    expect(modelProviders.getMinimaxModelSource).toHaveBeenCalledOnce();
    await expect(
      application.modelProviders?.listProviderPresets(),
    ).resolves.toEqual([
      expect.objectContaining({
        providerId: "openai",
        apiFormat: "openai-responses",
      }),
    ]);
    await expect(
      application.modelProviders?.getCodexOAuthStatus(),
    ).resolves.toEqual({
      state: "disconnected",
      providerId: "openai-codex",
    });
    await expect(
      application.modelProviders?.startCodexOAuthLogin({
        method: "device_code",
      }),
    ).resolves.toEqual({
      state: "pending",
      providerId: "openai-codex",
      authUrl: "https://auth.example",
    });
    expect(listProviderPresets).toHaveBeenCalledOnce();
    expect(oauth.getStatus).toHaveBeenCalledOnce();
    expect(oauth.startLogin).toHaveBeenCalledWith({ method: "device_code" });
    await application.modelProviders?.cancelCodexOAuthLogin("attempt-1");
    expect(oauth.cancelLogin).toHaveBeenCalledWith("attempt-1");
    await expect(
      application.modelProviders?.saveCandidate({
        candidate: {
          name: "OpenAI",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          apiFormat: "openai-responses",
          models: [{ modelId: "gpt-5.6", reasoning: true }],
        },
        modelId: "gpt-5.6",
        saveAndUse: true,
      }),
    ).resolves.toMatchObject({ success: true });
    expect(modelProviders.saveUserModelProviderCandidate).toHaveBeenCalledWith({
      candidate: {
        name: "OpenAI",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        apiFormat: "openai-responses",
        models: [{ modelId: "gpt-5.6", reasoning: true }],
      },
      modelId: "gpt-5.6",
      saveAndUse: true,
    });
    const savedCandidate = {
      providerId: "custom_provider:work",
      expectedRevision: "rev-1",
      baseUrl: "https://models.example/v1",
    };
    await expect(
      application.modelProviders?.discoverCandidate(savedCandidate),
    ).resolves.toEqual([{ modelId: "latest" }]);
    expect(modelProviders.discoverUserModelsCandidate).toHaveBeenCalledWith(
      savedCandidate,
    );
    await application.modelProviders?.saveCandidate({
      candidate: {
        ...savedCandidate,
        models: [{ modelId: "latest", configurationSource: "discovered" }],
      },
      skipConnectionTest: true,
      saveAndUse: false,
    });
    expect(
      modelProviders.saveUserModelProviderCandidate,
    ).toHaveBeenLastCalledWith({
      candidate: {
        ...savedCandidate,
        models: [{ modelId: "latest", configurationSource: "discovered" }],
      },
      skipConnectionTest: true,
      saveAndUse: false,
    });
    expect(application.events.watch).toEqual(expect.any(Function));
  });
});

describe("ModelProviderApplication stale parameter recovery (#653)", () => {
  const m4Catalog = {
    limit: { context: 400_000, output: 128_000 },
    contextWindowOptions: [400_000, 1_000_000],
    thinking_config: { mode: "forced_on" as const },
    thinking: { effortOptions: ["default", "low", "high"], defaultEffort: "default" },
  };

  it("does not leak a retired minimax-legacy 512k default onto M4 and allows selecting M4", async () => {
    let savedConfig: LocalRuntimeConfig = {
      dataDir: "/tmp/mcode-issue-653",
      defaultModel: "custom_provider:minimax-legacy/retired-model",
      defaultModelContextWindow: 512_000,
      provider: {
        minimax: {
          options: { authMode: "managed-login" },
          models: { "MiniMax-M4": m4Catalog, "MiniMax-M3.1-Flash": {} },
          model_order: ["MiniMax-M4", "MiniMax-M3.1-Flash"],
        },
      },
      custom_provider: {
        "minimax-legacy": {
          options: { baseURL: "https://agent.minimax.cn/mavis/api/v1/llm/v1" },
          models: { "MiniMax-M3.1-Flash": {} },
        },
      },
    };
    const setDefaultModel = vi.fn(async (modelKey: string, variant?: string, options?: { contextLimit?: number }) => {
      savedConfig = {
        ...savedConfig,
        defaultModel: modelKey,
        defaultModelVariant: variant,
        defaultModelContextWindow: options?.contextLimit,
      };
    });
    const app = new ModelProviderApplication({
      config: () => savedConfig,
      providers: {
        loadCacheData: () => ({ version: 1, model_status: {}, provider_status: {} }),
        assertModelSelectable: () => undefined,
      } as never,
      sessions: { get: async () => undefined, update: vi.fn(), updateAdvisor: vi.fn() },
      setDefaultModel,
      setDefaultAdvisor: vi.fn(async () => undefined),
    });

    const listed = await app.list({});
    const selected = listed.find((entry) => entry.selected);
    expect(selected).toMatchObject({
      providerId: "minimax",
      modelId: "MiniMax-M4",
      contextLimit: 400_000,
    });
    await expect(
      app.select({
        providerId: "minimax",
        modelId: "MiniMax-M4",
        contextLimit: selected?.contextLimit,
        thinking: { effort: "default" },
      }),
    ).resolves.toBe(true);
    expect(savedConfig.defaultModel).toBe("minimax/MiniMax-M4");
    expect(savedConfig.defaultModelContextWindow).toBe(400_000);
  });

  it("sanitizes unscoped stale default parameters while keeping accepted same-model session echoes and clearing repaired session limits", async () => {
    const config: LocalRuntimeConfig = {
      dataDir: "/tmp/mcode-stale-default-sanitization",
      defaultModel: "minimax/MiniMax-M4",
      defaultModelContextWindow: 512_000,
      defaultModelThinking: { effort: "removed-gear" },
      provider: {
        minimax: {
          options: { authMode: "managed-login" },
          models: { "MiniMax-M4": { ...m4Catalog, contextWindowOptions: [400_000] } },
        },
      },
    };
    const app = new ModelProviderApplication({
      config: () => config,
      providers: {
        loadCacheData: () => ({ version: 1, model_status: {}, provider_status: {} }),
        assertModelSelectable: () => undefined,
      } as never,
      sessions: {
        get: async () => ({
          effectiveModel: "minimax/MiniMax-M4",
          effectiveModelContextWindow: 1_000_000,
          effectiveModelThinking: { effort: "max" },
        }),
        update: vi.fn(),
        updateAdvisor: vi.fn(),
      },
      setDefaultModel: vi.fn(async () => undefined),
      setDefaultAdvisor: vi.fn(async () => undefined),
    });

    const unscoped = (await app.list({})).find((entry) => entry.selected);
    expect(unscoped?.contextLimit).toBe(400_000);
    expect(unscoped?.thinking).toBeUndefined();

    const scoped = (await app.list({ sessionId: "s-1" })).find((entry) => entry.selected);
    expect(scoped).toMatchObject({
      contextLimit: 1_000_000,
      thinking: { effort: "max" },
    });

    const mutateSession = vi.fn(async () => ({}));
    await createSessionModelRepair({ mutateSession }).repairSessionModel({
      sessionId: "s-repair",
      effectiveModel: "minimax/MiniMax-M4",
      effectiveModelVariant: null,
      effectiveModelThinking: null,
    });
    expect(mutateSession).toHaveBeenCalledWith("s-repair", {
      effectiveModel: "minimax/MiniMax-M4",
      effectiveModelVariant: null,
      effectiveModelThinking: null,
      effectiveModelContextWindow: null,
      effectiveModelMaxOutputTokens: null,
    });
  });
});
