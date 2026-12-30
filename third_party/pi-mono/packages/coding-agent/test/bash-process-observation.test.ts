import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as shellUtils from "../src/utils/shell.js";
import { describe, expect, it, vi } from "vitest";
import {
  BashExecutionError,
  canResolveWindowsShellExecutable,
  createBashTool,
  createLocalBashOperations,
} from "../src/core/tools/bash.js";

describe("canResolveWindowsShellExecutable virtual Win32 path & PATHEXT resolution (F-d61ef9, F-e98476, F-4f5574)", () => {
  it("resolves virtual Windows absolute paths, relative paths, quoted PATH+PATHEXT bare names, and strict explicit extensions identically on all OSes", () => {
    const normalizeWinPath = (p: string) => p.replace(/\//g, "\\").toLowerCase();
    const virtualRegularFiles = new Set(
      [
        "C:\\Tools\\CustomBin\\pwsh.EXE",
        "C:\\Tools\\CustomBin\\strict.bat.EXE",
        "D:\\Work\\Project\\local-shell.cmd",
      ].map(normalizeWinPath),
    );
    const isVirtualRegularFile = (candidate: string) =>
      virtualRegularFiles.has(normalizeWinPath(candidate));

    const cwdDir = "D:\\Work\\Project";
    const binDir = "C:\\Tools\\CustomBin";
    const env: NodeJS.ProcessEnv = {
      Path: `"${binDir}";C:\\Missing\\Bin`,
      pathext: ".COM;.EXE;.CMD",
    };

    // 1. Bare name resolves via quoted `Path` + case-insensitive `pathext`, while missing bare name returns false.
    expect(canResolveWindowsShellExecutable("pwsh", cwdDir, env, isVirtualRegularFile)).toBe(true);
    expect(canResolveWindowsShellExecutable("pwsh.EXE", cwdDir, env, isVirtualRegularFile)).toBe(true);
    expect(
      canResolveWindowsShellExecutable("nonexistent-shell-bin", cwdDir, env, isVirtualRegularFile),
    ).toBe(false);

    // 2. Explicit extension MUST match strictly and MUST NOT append extra PATHEXT suffixes.
    expect(canResolveWindowsShellExecutable("strict.bat", cwdDir, env, isVirtualRegularFile)).toBe(
      false,
    );
    expect(
      canResolveWindowsShellExecutable("strict.bat.EXE", cwdDir, env, isVirtualRegularFile),
    ).toBe(true);

    // 3. Relative path (forward or backslash) resolves against Win32 `cwd`, and missing relative path returns false.
    expect(
      canResolveWindowsShellExecutable("./local-shell", cwdDir, env, isVirtualRegularFile),
    ).toBe(true);
    expect(
      canResolveWindowsShellExecutable(".\\local-shell.cmd", cwdDir, env, isVirtualRegularFile),
    ).toBe(true);
    expect(
      canResolveWindowsShellExecutable("./missing-rel-shell", cwdDir, env, isVirtualRegularFile),
    ).toBe(false);

    // 4. Absolute file returns true; directory or missing file returns false.
    expect(
      canResolveWindowsShellExecutable(
        "C:\\Tools\\CustomBin\\pwsh.EXE",
        cwdDir,
        env,
        isVirtualRegularFile,
      ),
    ).toBe(true);
    expect(canResolveWindowsShellExecutable(binDir, cwdDir, env, isVirtualRegularFile)).toBe(false);
    expect(
      canResolveWindowsShellExecutable(
        "C:\\Tools\\CustomBin\\absent.exe",
        cwdDir,
        env,
        isVirtualRegularFile,
      ),
    ).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "preserves spawn_failed and native error codes (EINVAL / UNKNOWN) on Windows when an existing shell file on disk cannot be directly spawned (F-71630e)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-win-nonspawnable-"));
      try {
        const cmdShell = join(dir, "non-pe-shell.cmd");
        const invalidExe = join(dir, "corrupt-pe-shell.exe");
        writeFileSync(cmdShell, "@echo off\r\necho hi\r\n");
        writeFileSync(invalidExe, "not-a-valid-pe-header");

        expect(canResolveWindowsShellExecutable(cmdShell, dir, process.env)).toBe(true);
        expect(canResolveWindowsShellExecutable(invalidExe, dir, process.env)).toBe(true);

        for (const [badShell, expectedCode] of [
          [cmdShell, "EINVAL"],
          [invalidExe, "UNKNOWN"],
        ] as const) {
          const events: string[] = [];
          const tool = createBashTool(dir, {
            operations: createLocalBashOperations({
              shellConfig: { shell: badShell, args: ["-c"], type: "sh" },
            }),
          });
          await expect(tool.execute("bad-win-shell", { command: "exit 0" })).rejects.toMatchObject({
            details: {
              execution: {
                status: "failed",
                reason: "spawn_failed",
                exitCode: null,
                errorCode: expectedCode,
              },
            },
          });

          const ops = createLocalBashOperations({
            shellConfig: { shell: badShell, args: ["-c"], type: "sh" },
          });
          await expect(
            ops.exec("exit 0", dir, {
              onData: () => {},
              onProcessEvent: (e) => events.push(e.type),
            }),
          ).rejects.toMatchObject({ code: expectedCode });
          expect(events).toEqual(["spawn_failed"]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "preserves exit code 0, nonzero exit codes, spawned observation, and clean stderr for unguarded direct-argv Windows shells routed through the stdin launcher (F-604402)",
    async () => {
      const directArgvShellConfig = {
        shell: process.execPath,
        args: ["-e"],
        type: "sh" as const,
      };
      const ops = createLocalBashOperations({ shellConfig: directArgvShellConfig });
      const tool = createBashTool(tmpdir(), { operations: ops });

      // 1. Successful exit code 0 through `createBashTool` + `createLocalBashOperations`: must NOT crash with ERR_IPC_DISCONNECTED or pollute stderr!
      const okEvents: string[] = [];
      let okStdout = "";
      let okStderr = "";
      const okExec = await ops.exec(
        'process.stdout.write("argv-ok-out"); process.exit(0);',
        tmpdir(),
        {
          onData: (chunk, stream) => {
            if (stream === "stderr") okStderr += chunk.toString("utf8");
            else okStdout += chunk.toString("utf8");
          },
          onProcessEvent: (e) => okEvents.push(e.type),
        },
      );
      expect(okExec).toEqual({ exitCode: 0, signal: null });
      expect(okStdout).toBe("argv-ok-out");
      expect(okStderr).toBe("");
      expect(okEvents).toContain("spawned");
      expect(okEvents).not.toContain("spawn_failed");

      const toolOk = await tool.execute("win-argv-ok", {
        command: 'process.stdout.write("tool-argv-zero");',
      });
      expect(toolOk.details?.execution).toMatchObject({
        status: "succeeded",
        reason: "exited",
        exitCode: 0,
      });
      expect(toolOk.details?.processOutput?.stderr).toBe("");

      // 2. Nonzero exit code (7) is forwarded verbatim with clean stderr (no ERR_IPC_DISCONNECTED stack).
      await expect(
        tool.execute("win-argv-exit-7", {
          command: 'process.stderr.write("user-err"); process.exit(7);',
        }),
      ).rejects.toMatchObject({
        details: {
          execution: { status: "failed", reason: "exited", exitCode: 7 },
          processOutput: { stdout: "", stderr: "user-err", exitCode: 7 },
        },
      });
    },
  );
});

describe("local Bash process observations", () => {
  it.each([false, true])("executes a host-resolved shell without another path check (guard=%s)", async (parentDeathGuard) => {
    const shellConfig = shellUtils.getShellConfig();
    const resolve = vi.spyOn(shellUtils, "getShellConfig").mockImplementation(() => {
      throw new Error("Custom shell path not found");
    });
    try {
      const result = await createLocalBashOperations({ shellConfig, parentDeathGuard }).exec(
        "exit 7", tmpdir(), { onData: () => {} },
      );
      expect(result.exitCode).toBe(7);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });
  it("preserves the real spawn error when a resolved executable disappears", async () => {
    const onProcessEvent = vi.fn();
    const operations = createLocalBashOperations({
      shellConfig: { shell: join(tmpdir(), "pi-missing-shell", "shell.exe"), args: ["-c"], type: "sh" },
    });
    await expect(operations.exec("exit 0", tmpdir(), { onData: () => {}, onProcessEvent }))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(onProcessEvent).toHaveBeenCalledWith({ type: "spawn_failed", processRole: "shell" });
  });
  it("preserves ENOENT and spawn_failed when a bare or relative shell name does not exist on PATH (F-7e805b)", async () => {
    const onProcessEvent = vi.fn();
    const tool = createBashTool(tmpdir(), {
      operations: createLocalBashOperations({
        shellConfig: { shell: "pi-nonexistent-bare-shell-f7e805b", args: ["-c"], type: "sh" },
      }),
    });
    await expect(tool.execute("missing-bare-shell", { command: "exit 0" })).rejects.toMatchObject({
      code: "ENOENT",
      details: {
        execution: { status: "failed", reason: "spawn_failed", exitCode: null, errorCode: "ENOENT" },
      },
    });
    const operations = createLocalBashOperations({
      shellConfig: { shell: "./pi-nonexistent-relative-shell-f7e805b", args: ["-c"], type: "sh" },
    });
    await expect(operations.exec("exit 0", tmpdir(), { onData: () => {}, onProcessEvent }))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(onProcessEvent).toHaveBeenCalledWith({ type: "spawn_failed", processRole: "shell" });
  });
  it.skipIf(process.platform === "win32")("preserves a real terminating signal and rejects the interrupted command", async () => {
    const result = await createLocalBashOperations().exec("kill -TERM $$", tmpdir(), { onData: () => {} });
    expect(result).toEqual({ exitCode: null, signal: "SIGTERM" });
    const failed = createBashTool(tmpdir()).execute("signal-exit", {
      command: "printf 'partial-output'; kill -TERM $$", timeout: 3,
    });
    await expect(failed).rejects.toBeInstanceOf(BashExecutionError);
    await expect(failed).rejects.toMatchObject({
      message: "partial-output\n\nCommand terminated by signal SIGTERM",
      details: {
        execution: { status: "failed", reason: "signaled", exitCode: null, signal: "SIGTERM" },
        processOutput: { stdout: "partial-output", stderr: "", exitCode: null },
      },
    });
  });
  it("keeps separate streams and the exit code on failed commands", async () => {
    const tool = createBashTool(tmpdir(), { operations: {
      separatesOutputStreams: true,
      exec: async (_command, _cwd, options) => {
        options.onData(Buffer.from("out"), "stdout");
        options.onData(Buffer.from("err"), "stderr");
        return { exitCode: 7 };
      },
    } });
    await expect(tool.execute("failed", { command: "unused" })).rejects.toMatchObject({
      details: {
        execution: { status: "failed", reason: "exited", exitCode: 7 },
        processOutput: { stdout: "out", stderr: "err", exitCode: 7, interrupted: false },
      },
    });
  });
  it("rejects an unknown exit while retaining output from custom operations", async () => {
    const tool = createBashTool(tmpdir(), {
      operations: { exec: async (_command, _cwd, options) => {
        options.onData(Buffer.from("partial-output"));
        return { exitCode: null };
      } },
    });
    await expect(tool.execute("unknown-exit", { command: "unused" })).rejects.toThrow(
      "partial-output\n\nCommand terminated without an exit code",
    );
  });
  it("preserves a spawn failure code without inventing an exit code", async () => {
    const tool = createBashTool(tmpdir(), {
      operations: {
        exec: async (_command, _cwd, options) => {
          options.onProcessEvent?.({ type: "spawn_failed", processRole: "shell" });
          throw Object.assign(new Error("spawn failed"), { code: "ENOENT" });
        },
      },
    });
    await expect(tool.execute("spawn-error", { command: "unused" })).rejects.toMatchObject({
      code: "ENOENT",
      details: {
        execution: { status: "failed", reason: "spawn_failed", exitCode: null, errorCode: "ENOENT" },
      },
    });
  });
  it("observes a real shell spawn without changing a nonzero exit", async () => {
    const onProcessEvent = vi.fn();
    const result = await createLocalBashOperations().exec("exit 7", tmpdir(), { onData: () => {}, onProcessEvent });
    expect(result.exitCode).toBe(7);
    expect(onProcessEvent).toHaveBeenCalledWith({ type: "spawned", processRole: "shell" });
  });
  it("does not fabricate a spawn before cancellation or cwd validation", async () => {
    const onProcessEvent = vi.fn();
    await expect(createLocalBashOperations().exec("exit 0", tmpdir(), {
      onData: () => {}, signal: AbortSignal.abort(), onProcessEvent,
    })).rejects.toThrow("aborted");
    expect(onProcessEvent).not.toHaveBeenCalled();
  });
  it("reports timeout from the timer and ignores throwing observers", async () => {
    const onProcessEvent = vi.fn(() => { throw new Error("observer failed"); });
    const command = process.platform === "win32" ? "Start-Sleep -Seconds 3" : "sleep 3";
    await expect(createLocalBashOperations().exec(command, tmpdir(), {
      onData: () => {}, timeout: 0.05, onProcessEvent,
    })).rejects.toThrow("timeout:");
    expect(onProcessEvent).toHaveBeenCalledWith({ type: "timer_started", processRole: "shell", atMs: expect.any(Number) });
    expect(onProcessEvent).toHaveBeenCalledWith({ type: "timeout", processRole: "shell" });
  });
});
