import { describe, expect, it, vi } from "vitest";

import type { TuiChatSnapshot } from "../../../../../src/tui/controller/chat-controller.js";
import type { TuiAgentInteractionReadback } from "../../../../../src/tui/controller/interaction/interaction-flow.js";
import { TuiChromeFlow } from "../../../../../src/tui/controller/product/chrome-flow.js";
import type {
  TuiActivityLineState,
  TuiComposerState,
  TuiShellState,
} from "../../../../../src/tui/shell/index.js";
import { TranscriptStore } from "../../../../../src/tui/transcript/store.js";
import {
  createTuiCommandCatalog,
  isTuiCommandDiscoverable,
  type TuiCommand,
} from "../../../../../src/tui/commands/catalog.js";

describe("TuiChromeFlow agent status sequence", () => {
  it("projects the live Draft as prompt, command, or Skill instructions", () => {
    let draft = "Explain this repository";
    const composers: TuiComposerState[] = [];
    const shellSink = { setState: vi.fn() };
    const skillCommands: readonly TuiCommand[] = [
      {
        name: "docs",
        description: "[Skill] Read project docs",
        category: "Capability",
        invocationKind: "skill",
        argumentHint: "[instructions]",
        usage: "/docs [instructions]",
        composerTemplate: "/docs ",
      },
    ];
    const flow = new TuiChromeFlow({
      version: "0.1.0",
      workspace: "/workspace",
      queueEnabled: true,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: vi.fn(),
      setProgramStatus: vi.fn(),
      connection: () => ({ phase: "live", generation: 1 }),
      liveRunId: () => undefined,
      runProjection: () => ({
        queuedItems: [],
        queuedCount: 0,
        queueHandoffPending: false,
      }),
      transcript: new TranscriptStore(),
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      attachmentCount: () => 0,
      expandedDraft: () => draft,
      inputCommands: () => [
        ...createTuiCommandCatalog().commands.filter(isTuiCommandDiscoverable),
        ...skillCommands,
      ],
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      welcome: shellSink,
      status: shellSink,
      activity: { setState: vi.fn() },
      composer: { setState: (state) => composers.push(state) },
    });
    const snapshot = {
      status: "idle",
      sessions: [],
      session: { sessionId: "session-1" },
    } as TuiChatSnapshot;

    flow.update(snapshot);
    expect(composers.at(-1)?.inputIntent).toEqual({ kind: "prompt" });

    draft = "/context";
    flow.update(snapshot);
    expect(composers.at(-1)?.inputIntent).toEqual({
      kind: "command",
      token: "/context",
    });

    draft = "/context explain this repository";
    flow.update(snapshot);
    expect(composers.at(-1)?.inputIntent).toEqual({ kind: "prompt" });

    draft = "/docs summarize this repository";
    flow.update(snapshot);
    expect(composers.at(-1)?.inputIntent).toEqual({
      kind: "skill-instructions",
      token: "/docs",
    });
  });

  it("carries warning hints to the composer and clears the tone on replacement or dismissal", () => {
    const composers: TuiComposerState[] = [];
    const shellSink = { setState: vi.fn() };
    const flow = new TuiChromeFlow({
      version: "0.1.0",
      workspace: "/workspace",
      queueEnabled: true,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: vi.fn(),
      setProgramStatus: vi.fn(),
      connection: () => ({ phase: "live", generation: 1 }),
      liveRunId: () => undefined,
      runProjection: () => ({
        queuedItems: [],
        queuedCount: 0,
        queueHandoffPending: false,
      }),
      transcript: new TranscriptStore(),
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      attachmentCount: () => 0,
      expandedDraft: () => "",
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      welcome: shellSink,
      status: shellSink,
      activity: { setState: vi.fn() },
      composer: { setState: (state) => composers.push(state) },
    });
    const snapshot = {
      status: "idle",
      sessions: [],
      session: { sessionId: "session-1" },
    } as TuiChatSnapshot;

    flow.setHint("Run /btw first.", "warning");
    flow.update(snapshot);
    expect(composers.at(-1)).toMatchObject({
      hint: "Run /btw first.",
      hintTone: "warning",
    });

    flow.setHint("Draft restored");
    flow.update(snapshot);
    expect(composers.at(-1)?.hint).toBe("Draft restored");
    expect(composers.at(-1)?.hintTone).toBeUndefined();

    flow.setHint("Run /btw first.", "warning");
    flow.setHint(undefined);
    flow.update(snapshot);
    expect(composers.at(-1)?.hint).toBeUndefined();
    expect(composers.at(-1)?.hintTone).toBeUndefined();
  });

  it("places the server startup animation in the composer header slot", () => {
    const activities: TuiActivityLineState[] = [];
    const composers: TuiComposerState[] = [];
    const shellSink = { setState: vi.fn() };
    const flow = new TuiChromeFlow({
      version: "0.1.0",
      workspace: "/workspace",
      queueEnabled: true,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: vi.fn(),
      setProgramStatus: vi.fn(),
      connection: () => ({ phase: "live", generation: 1 }),
      liveRunId: () => undefined,
      runProjection: () => ({
        queuedItems: [],
        queuedCount: 0,
        queueHandoffPending: false,
      }),
      transcript: new TranscriptStore(),
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      attachmentCount: () => 0,
      expandedDraft: () => "",
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      welcome: shellSink,
      status: shellSink,
      activity: { setState: (state) => activities.push(state) },
      composer: { setState: (state) => composers.push(state) },
    });

    flow.setWelcomeTip({
      id: "codex-handoff",
      command: "resume-codex",
      text: "Tip: Ctrl+U resumes your recent Codex session",
      shortText: "Tip: Ctrl+U resumes Codex",
    });
    flow.setStartupHint("⠋ Starting server...");
    flow.update({ status: "starting", sessions: [] } as TuiChatSnapshot);

    expect(activities.at(-1)).toEqual({ phase: "idle" });
    expect(composers.at(-1)).toMatchObject({
      surface: "welcome",
      hint: "⠋ Starting server...",
      headerHidden: false,
    });

    flow.setStartupHint(undefined);
    flow.update({ status: "idle", sessions: [] } as TuiChatSnapshot);
    expect(composers.at(-1)).toMatchObject({
      surface: "welcome",
      mode: "message",
      contextualTip: {
        id: "codex-handoff",
        command: "resume-codex",
      },
    });
    expect(composers.at(-1)?.hint).toBeUndefined();
  });

  it("increments only when the semantic tuple changes and resets on session switch", () => {
    let interaction: TuiAgentInteractionReadback | undefined;
    let agentCounts = { active: 0, total: 0 };
    let backgroundTasks = 0;
    const shells: TuiShellState[] = [];
    const setTerminalTitle = vi.fn();
    const setProgramStatus = vi.fn();
    const shellSink = {
      setState: (state: TuiShellState) => shells.push(state),
    };
    const flow = new TuiChromeFlow({
      version: "0.1.0",
      workspace: "/workspace",
      queueEnabled: true,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle,
      setProgramStatus,
      connection: () => ({ phase: "live", generation: 1 }),
      liveRunId: (snapshot) => snapshot.activeTurnId,
      runProjection: () => ({
        queuedItems: [],
        queuedCount: 0,
        queueHandoffPending: false,
      }),
      transcript: new TranscriptStore(),
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => interaction?.kind === "permission",
      activeQuestionnaire: () =>
        interaction?.kind === "questionnaire" || interaction?.kind === "plan",
      agentInteraction: () => interaction,
      agentCounts: () => agentCounts,
      backgroundTaskCount: () => backgroundTasks,
      attachmentCount: () => 0,
      expandedDraft: () => "",
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      welcome: shellSink,
      status: shellSink,
      activity: { setState: vi.fn() },
      composer: { setState: vi.fn() },
    });
    const snapshot = (sessionId: string): TuiChatSnapshot =>
      ({
        status: "idle",
        sessions: [],
        session: { sessionId },
      }) as TuiChatSnapshot;

    flow.update(snapshot("session-1"));
    flow.update(snapshot("session-1"));
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Ready | workspace (session-) | MCode");
    expect(shells.at(-1)).toMatchObject({
      agentSeq: "0",
      agentStatus: "ready",
      agentActiveCount: 0,
      agentTotalCount: 0,
      agentBackgroundCount: 0,
    });

    agentCounts = { active: 2, total: 3 };
    flow.update(snapshot("session-1"));
    expect(shells.at(-1)).toMatchObject({
      agentSeq: "1",
      agentActiveCount: 2,
      agentTotalCount: 3,
    });

    backgroundTasks = 1;
    flow.update(snapshot("session-1"));
    expect(shells.at(-1)).toMatchObject({ agentSeq: "2", agentBackgroundCount: 1 });
    backgroundTasks = 0;
    flow.update(snapshot("session-1"));
    expect(shells.at(-1)).toMatchObject({ agentSeq: "3", agentBackgroundCount: 0 });

    interaction = {
      kind: "permission",
      requestId: "permission-1",
      submitting: false,
    };
    const interactingSnapshot: TuiChatSnapshot = {
      ...snapshot("session-1"),
      status: "running",
      activeTurnId: "turn-1",
    };
    flow.update(interactingSnapshot);
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Needs approval | workspace (session-) | MCode");
    expect(setProgramStatus).toHaveBeenLastCalledWith("perm");
    expect(shells.at(-1)).toMatchObject({
      agentSeq: "4",
      agentStatus: "perm",
      agentRequestId: "permission-1",
    });

    interaction = { ...interaction, submitting: true };
    flow.update(interactingSnapshot);
    flow.update(interactingSnapshot);
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Working | workspace (session-) | MCode");
    expect(setProgramStatus).toHaveBeenLastCalledWith("run");
    expect(shells.at(-1)).toMatchObject({
      agentSeq: "5",
      agentStatus: "run",
      agentRunId: "turn-1",
    });
    expect(shells.at(-1)?.agentRequestId).toBeUndefined();

    interaction = undefined;
    flow.update(snapshot("session-2"));
    expect(shells.at(-1)).toMatchObject({
      agentSeq: "0",
      agentStatus: "ready",
    });

    flow.update({
      ...snapshot("session-2"),
      status: "running",
      activeTurnId: "turn-queued",
    });
    expect(shells.at(-1)).toMatchObject({
      agentStatus: "run",
      agentRunId: "turn-queued",
    });

    flow.update(snapshot("session-2"));
    expect(shells.at(-1)).toMatchObject({
      agentStatus: "run",
      agentRunId: "turn-queued",
    });

    flow.update({
      ...snapshot("session-2"),
      lastSettledTurn: {
        sessionId: "session-2",
        turnId: "turn-queued",
        status: "succeeded",
      },
    });
    expect(shells.at(-1)).toMatchObject({
      agentStatus: "done",
      agentRunId: "turn-queued",
    });
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Done | workspace (session-) | MCode");

    flow.update({
      ...snapshot("session-2"),
      lastSettledTurn: {
        sessionId: "session-1",
        turnId: "turn-session-1",
        status: "succeeded",
      },
    });
    expect(shells.at(-1)).toMatchObject({
      agentStatus: "done",
      agentRunId: "turn-queued",
    });

    flow.update({
      status: "idle",
      sessions: [],
      lastSettledTurn: {
        sessionId: "session-1",
        turnId: "turn-archived",
        status: "succeeded",
      },
    });
    expect(shells.at(-1)).toMatchObject({ agentStatus: "ready" });
    expect(shells.at(-1)?.agentRunId).toBeUndefined();
    expect(setProgramStatus).toHaveBeenLastCalledWith("ready");

    flow.update({
      ...snapshot("session-3"),
      account: { status: "needs-login", authMode: "managed-login" } as TuiChatSnapshot["account"],
    });
    expect(setProgramStatus).toHaveBeenLastCalledWith("auth");
    // The machine line keeps its fatal-error contract; human-facing outputs say why.
    expect(shells.at(-1)).toMatchObject({ agentStatus: "error" });
    expect(shells.at(-1)?.agentRunId).toBeUndefined();
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Needs login | workspace (session-) | MCode");
    const authenticated = {
      ...snapshot("session-3"),
      account: {
        status: "ready",
        authMode: "managed-login",
        managedTokenPresent: true,
      } as TuiChatSnapshot["account"],
    };
    flow.update(authenticated);
    expect(setProgramStatus).toHaveBeenLastCalledWith("ready");
    expect(shells.at(-1)).toMatchObject({ agentStatus: "ready" });
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Ready | workspace (session-) | MCode");
    flow.update({ ...authenticated, status: "running", activeTurnId: "after-login" });
    expect(setProgramStatus).toHaveBeenLastCalledWith("run");
    flow.update({
      ...authenticated,
      lastSettledTurn: { sessionId: "session-3", turnId: "after-login", status: "succeeded" },
    });
    expect(setProgramStatus).toHaveBeenLastCalledWith("done");
    flow.update(authenticated);
    expect(setProgramStatus).toHaveBeenLastCalledWith("done");

    flow.update({ ...snapshot("fatal-session"), status: "error", errorRetryable: false });
    expect(setProgramStatus).toHaveBeenLastCalledWith("error");
    flow.update(snapshot("fatal-session"));
    expect(setProgramStatus).toHaveBeenLastCalledWith("error");
    // A fatal error is not downgraded to a recoverable login wait.
    flow.update({
      ...snapshot("fatal-session"),
      account: { status: "needs-login", authMode: "managed-login" } as TuiChatSnapshot["account"],
    });
    expect(setProgramStatus).toHaveBeenLastCalledWith("error");
    expect(setTerminalTitle).toHaveBeenLastCalledWith("Error | workspace (fatal-se) | MCode");
  });

  it('holds [V] in run across the background notification handoff seam before the delivery Turn starts', () => {
    let backgroundTasks = 1;
    let notificationHandoffPending = false;
    const shells: TuiShellState[] = [];
    const shellSink = { setState: (state: TuiShellState) => shells.push(state) };
    const flow = new TuiChromeFlow({
      version: '0.1.0',
      workspace: '/workspace',
      queueEnabled: true,
      isStarted: () => true,
      isStopped: () => false,
      setTerminalTitle: vi.fn(),
      setProgramStatus: vi.fn(),
      connection: () => ({ phase: 'live', generation: 1 }),
      liveRunId: (snapshot) => snapshot.activeTurnId,
      runProjection: () => ({
        queuedItems: [],
        queuedCount: 0,
        queuePaused: false,
        queuePendingCount: 0,
        queueHandoffPending: false,
      }),
      transcript: new TranscriptStore(),
      shouldResumeDraftAfterLogin: () => false,
      activePermission: () => false,
      activeQuestionnaire: () => false,
      agentInteraction: () => undefined,
      backgroundTaskCount: () => backgroundTasks,
      notificationHandoffPending: () => notificationHandoffPending,
      attachmentCount: () => 0,
      expandedDraft: () => '',
      selectedModel: () => undefined,
      permissionMode: () => undefined,
      welcome: shellSink,
      status: shellSink,
      activity: { setState: vi.fn() },
      composer: { setState: vi.fn() },
    });
    const settledFirstTurn: TuiChatSnapshot = {
      status: 'idle',
      sessions: [],
      session: { sessionId: 'session-1' },
      lastSettledTurn: { sessionId: 'session-1', turnId: 'turn-1', status: 'succeeded' },
    } as TuiChatSnapshot;

    // Turn 1 finished while background build is still running (`background=1`).
    flow.update(settledFirstTurn);
    expect(shells.at(-1)).toMatchObject({
      agentStatus: 'done',
      agentRunId: 'turn-1',
      agentBackgroundCount: 1,
    });

    // Background build finishes and binds `turn-2` in receipts 237ms before `session.start(turn-2)`.
    backgroundTasks = 0;
    notificationHandoffPending = true;
    flow.update(settledFirstTurn);
    expect(shells.at(-1)).toMatchObject({
      agentStatus: 'run',
      agentBackgroundCount: 0,
    });

    // `session.start(turn-2)` arrives and clears the handoff latch; Turn 2 runs and then settles.
    notificationHandoffPending = false;
    flow.update({
      ...settledFirstTurn,
      status: 'running',
      activeTurnId: 'turn-2',
    });
    expect(shells.at(-1)).toMatchObject({
      agentStatus: 'run',
      agentRunId: 'turn-2',
      agentBackgroundCount: 0,
    });

    flow.update({
      status: 'idle',
      sessions: [],
      session: { sessionId: 'session-1' },
      lastSettledTurn: { sessionId: 'session-1', turnId: 'turn-2', status: 'succeeded' },
    } as TuiChatSnapshot);
    expect(shells.at(-1)).toMatchObject({
      agentStatus: 'done',
      agentRunId: 'turn-2',
      agentBackgroundCount: 0,
    });
  });
});
