import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/**
 * Per-invocation Windows Kernel Job Object fence for local tool child processes,
 * backed by the prebuilt native Go helper (`mavis-win-job-host.exe`) distributed
 * via Electron `extraResources` (`resources/win-job-host/win32-<arch>/`) and
 * Authenticode-signed during Windows release packaging (`win-sign-smctl.cjs`):
 *
 * - Zero runtime `csc.exe` compilation and zero unsigned `%LOCALAPPDATA%` binary drops:
 *   eliminates cold-start compiler latency, Windows Defender / EDR heuristic scans on
 *   newly written `.exe` files, and AppLocker blocks on user-writable directories.
 * - Each invocation gets its own nested NT Job Object (`JOB_OBJECT_LIMIT_BREAKAWAY_OK`,
 *   plus `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` while active when
 *   `killOnParentDeath: true`).
 * - Why `JOB_OBJECT_LIMIT_BREAKAWAY_OK` is set on `ASSIGN`: Electron/Desktop hosts
 *   already run inside Chromium's outer Windows Job Object (which sets
 *   `JOB_OBJECT_LIMIT_BREAKAWAY_OK`), and Windows NT requires *every* Job in a nested
 *   parent chain to carry `JOB_OBJECT_LIMIT_BREAKAWAY_OK` whenever a tool command
 *   explicitly spawns a detached service with `CREATE_BREAKAWAY_FROM_JOB` (otherwise
 *   `CreateProcess` fails outright with `ERROR_ACCESS_DENIED`). Ordinary detached or
 *   reparented children/grandchildren (`detached: true`, `Start-Process`, background
 *   subshells `&`) do *not* pass `CREATE_BREAKAWAY_FROM_JOB` and remain strictly
 *   inside this invocation Job.
 * - On timeout or `AbortSignal` cancellation, `terminate()` calls
 *   `TerminateJobObject`, reaping every descendant in the NT kernel even after
 *   intermediate shells exit.
 * - On normal completion, `release()` dynamically clears
 *   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via `SetInformationJobObject` before
 *   closing the Job handle (keeping `pendingReleaseAttempts` pinned so idle helper
 *   shutdown is suppressed until disarm succeeds, while bounding active pipe-pinning
 *   retries so one-shot CLIs exit naturally).
 * - Inside `main()`, `mavis-win-job-host.exe` opens its own mapped executable image
 *   with Win32 `FILE_SHARE_READ` only (withholding `FILE_SHARE_WRITE` and
 *   `FILE_SHARE_DELETE` on NTFS for the helper's lifetime) and reports
 *   `READY\t<sha256>`, which Node verifies against the file descriptor digest
 *   computed prior to spawn.
 */

export interface WindowsJobObjectLease {
	readonly ready: Promise<boolean>;
	terminate(): Promise<boolean>;
	release(): Promise<void>;
}

const PREBUILT_BINARY_NAME = "mavis-win-job-host.exe";
const JOB_HOST_IDLE_SHUTDOWN_MS = 10 * 60_000;
const SPAWN_RETRY_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_SPAWN_FAILURES = 2;
const RELEASE_RETRY_INTERVAL_MS = 1_000;
const MAX_RELEASE_RETRIES = 3;

interface VerifiedHostBinary {
	readonly path: string;
	readonly sha256: string;
	readonly size: number;
}

let activeHostBinary: VerifiedHostBinary | undefined;
let permanentlyUnavailable = false;
let lastSpawnFailureAtMs = 0;
let consecutiveSpawnFailures = 0;
let injectedSpawnFailureForTests = false;
let warnedUnavailableOnce = false;

function recordSpawnFailure(reason: string): void {
	consecutiveSpawnFailures += 1;
	lastSpawnFailureAtMs = Date.now();
	if (consecutiveSpawnFailures >= MAX_CONSECUTIVE_SPAWN_FAILURES) {
		permanentlyUnavailable = true;
	}
	warnJobHostUnavailableOnce(reason);
}

export function warnJobHostUnavailableOnce(reason: string): void {
	if (warnedUnavailableOnce) return;
	warnedUnavailableOnce = true;
	process.emitWarning(`Windows Job Object fence unavailable (${reason}); falling back to taskkill.`, {
		code: "MAVIS_WIN_JOB_FENCE_FALLBACK",
	});
}

function computeFdSha256(fd: number): { readonly sha256: string; readonly size: number } {
	const stat = fstatSync(fd);
	const hash = createHash("sha256");
	const buf = Buffer.allocUnsafe(64 * 1024);
	let offset = 0;
	for (;;) {
		const n = readSync(fd, buf, 0, buf.byteLength, offset);
		if (n <= 0) break;
		hash.update(buf.subarray(0, n));
		offset += n;
	}
	return { sha256: hash.digest("hex"), size: stat.size };
}

function resolveCandidateJobHostPaths(): readonly string[] {
	const candidates: string[] = [];
	const explicitPath = process.env.MAVIS_WIN_JOB_HOST_PATH?.trim();
	if (explicitPath && win32.isAbsolute(explicitPath)) {
		candidates.push(explicitPath);
	}
	const platformDir = `win32-${process.arch}`;
	const procWithResources = process as NodeJS.Process & { readonly resourcesPath?: string };
	if (typeof procWithResources.resourcesPath === "string" && procWithResources.resourcesPath.length > 0) {
		candidates.push(
			join(procWithResources.resourcesPath, "resources", "win-job-host", platformDir, PREBUILT_BINARY_NAME),
		);
	}
	try {
		const moduleDir = dirname(fileURLToPath(import.meta.url));
		candidates.push(
			resolve(
				moduleDir,
				"..",
				"..",
				"..",
				"..",
				"..",
				"..",
				"apps",
				"electron",
				"resources",
				"win-job-host",
				platformDir,
				PREBUILT_BINARY_NAME,
			),
		);
	} catch {
		// Ignore non-file module URLs in synthetic bundle environments.
	}
	return candidates;
}

function resolveVerifiedPrebuiltBinary(): VerifiedHostBinary | null {
	if (process.platform !== "win32" || permanentlyUnavailable) {
		return null;
	}
	if (
		lastSpawnFailureAtMs > 0 &&
		Date.now() - lastSpawnFailureAtMs < SPAWN_RETRY_BACKOFF_MS
	) {
		return null;
	}
	if (injectedSpawnFailureForTests) {
		injectedSpawnFailureForTests = false;
		recordSpawnFailure("injected spawn failure for tests");
		return null;
	}

	const candidates = resolveCandidateJobHostPaths();
	const binaryPath = candidates.find((candidate) => existsSync(candidate));
	if (!binaryPath) {
		permanentlyUnavailable = true;
		warnJobHostUnavailableOnce(`${PREBUILT_BINARY_NAME} not found`);
		return null;
	}

	try {
		const fd = openSync(binaryPath, "r");
		let digest: { readonly sha256: string; readonly size: number };
		try {
			digest = computeFdSha256(fd);
		} finally {
			closeSync(fd);
		}
		if (digest.size <= 0) {
			recordSpawnFailure(`${PREBUILT_BINARY_NAME} is empty`);
			return null;
		}
		return {
			path: binaryPath,
			sha256: digest.sha256,
			size: digest.size,
		};
	} catch (err) {
		recordSpawnFailure(err instanceof Error ? err.message : "failed to read prebuilt helper");
		return null;
	}
}

type JobHostChild = ChildProcessByStdio<Writable, Readable, null>;

type RefablePipeStream = NodeJS.ReadableStream | NodeJS.WritableStream;

function setStreamEventLoopRef(stream: RefablePipeStream | null | undefined, referenced: boolean): void {
	if (!stream) return;
	const method = referenced ? "ref" : "unref";
	const direct = Reflect.get(stream, method);
	if (typeof direct === "function") {
		direct.call(stream);
	}
	const handle = Reflect.get(stream, "_handle");
	if (handle && typeof handle === "object") {
		const handleMethod = Reflect.get(handle, method);
		if (typeof handleMethod === "function") {
			handleMethod.call(handle);
		}
	}
}

class SharedWindowsJobHost {
	private child: JobHostChild | undefined;
	private starting: Promise<JobHostChild | null> | undefined;
	private nextReqId = 0;
	private readonly pending = new Map<string, (ok: boolean) => void>();
	private readonly pendingReleaseAttempts = new Map<string, number>();
	private releaseRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private activeLeases = 0;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private failNextReleaseCountForTests = 0;
	private failNextAssignForTests = false;
	private delayNextAssignMsForTests = 0;
	private lineBuffer = "";
	private shuttingDownIntentionally = false;

	private hasActiveReleaseRetries(): boolean {
		for (const attempts of this.pendingReleaseAttempts.values()) {
			if (attempts < MAX_RELEASE_RETRIES) return true;
		}
		return false;
	}

	private syncEventLoopRefs(): void {
		const active = this.child;
		if (!active) return;
		const mustStayReferenced =
			this.activeLeases > 0 ||
			this.pending.size > 0 ||
			this.hasActiveReleaseRetries();
		setStreamEventLoopRef(active.stdin, mustStayReferenced);
		setStreamEventLoopRef(active.stdout, mustStayReferenced);
	}

	async prewarm(): Promise<boolean> {
		if (process.platform !== "win32") return false;
		const host = await this.ensureStarted();
		this.scheduleIdleShutdownIfEmpty();
		return host !== null;
	}

	getStateForTests(): {
		readonly isRunning: boolean;
		readonly hasIdleTimer: boolean;
		readonly pendingReleaseCount: number;
		readonly activeReleaseRetryCount: number;
		readonly permanentlyUnavailable: boolean;
	} {
		let activeReleaseRetryCount = 0;
		for (const attempts of this.pendingReleaseAttempts.values()) {
			if (attempts < MAX_RELEASE_RETRIES) activeReleaseRetryCount += 1;
		}
		return {
			isRunning: Boolean(this.child && this.child.exitCode === null && !this.child.killed),
			hasIdleTimer: this.idleTimer !== undefined,
			pendingReleaseCount: this.pendingReleaseAttempts.size,
			activeReleaseRetryCount,
			permanentlyUnavailable,
		};
	}

	injectNextReleaseFailureForTests(count = 1): void {
		this.failNextReleaseCountForTests = Math.max(0, Math.floor(count));
	}

	injectNextAssignFailureForTests(): void {
		this.failNextAssignForTests = true;
	}

	delayNextAssignForTests(delayMs: number): void {
		this.delayNextAssignMsForTests = Math.max(0, delayMs);
	}

	acquireLease(pid: number, killOnParentDeath: boolean): WindowsJobObjectLease {
		const jobId = randomUUID();
		this.activeLeases += 1;
		this.clearIdleTimer();
		this.syncEventLoopRefs();
		const assignDelayMs = this.delayNextAssignMsForTests;
		this.delayNextAssignMsForTests = 0;
		const failAssign = this.failNextAssignForTests;
		this.failNextAssignForTests = false;
		const flushPromise =
			assignDelayMs > 0
				? this.flushPendingReleases(true).then(
						() => new Promise<void>((resolveDelay) => setTimeout(resolveDelay, assignDelayMs)),
					)
				: this.flushPendingReleases(true);

		let settled = false;
		const finalizeCounts = () => {
			if (settled) return false;
			settled = true;
			this.activeLeases = Math.max(0, this.activeLeases - 1);
			this.scheduleIdleShutdownIfEmpty();
			return true;
		};

		const ready = flushPromise.then(async () => {
			if (failAssign) {
				warnJobHostUnavailableOnce(`ASSIGN command did not succeed (jobId=${jobId})`);
				return false;
			}
			const assigned = await this.sendCommand([
				"ASSIGN",
				jobId,
				String(pid),
				killOnParentDeath ? "1" : "0",
			]);
			if (!assigned) {
				warnJobHostUnavailableOnce(`ASSIGN command did not succeed (jobId=${jobId})`);
			}
			return assigned;
		});

		return {
			ready,
			terminate: async () => {
				if (!finalizeCounts()) return false;
				const assigned = await ready;
				this.pendingReleaseAttempts.delete(jobId);
				const ok =
					assigned || this.child ? await this.sendCommand(["TERMINATE", jobId]) : false;
				if (!ok) {
					warnJobHostUnavailableOnce(`TERMINATE command did not succeed (jobId=${jobId})`);
				}
				this.scheduleIdleShutdownIfEmpty();
				return ok;
			},
			release: async () => {
				if (!finalizeCounts()) return;
				await ready;
				const activeChild = this.child;
				let ok = false;
				if (this.failNextReleaseCountForTests > 0) {
					this.failNextReleaseCountForTests -= 1;
					ok = false;
				} else if (activeChild) {
					ok = await this.sendCommand(["RELEASE", jobId]);
				}
				if (!ok) {
					if (
						killOnParentDeath &&
						activeChild &&
						this.child === activeChild &&
						!this.pendingReleaseAttempts.has(jobId)
					) {
						this.pendingReleaseAttempts.set(jobId, 0);
						this.clearIdleTimer();
						this.scheduleReleaseRetry();
					}
					warnJobHostUnavailableOnce(`RELEASE disarm command did not succeed (jobId=${jobId})`);
				}
				this.scheduleIdleShutdownIfEmpty();
			},
		};
	}

	private clearReleaseRetryTimer(): void {
		if (!this.releaseRetryTimer) return;
		clearTimeout(this.releaseRetryTimer);
		this.releaseRetryTimer = undefined;
	}

	private scheduleReleaseRetry(): void {
		if (this.releaseRetryTimer || !this.hasActiveReleaseRetries() || !this.child) return;
		this.releaseRetryTimer = setTimeout(() => {
			this.releaseRetryTimer = undefined;
			void this.flushPendingReleases(false);
		}, RELEASE_RETRY_INTERVAL_MS);
		this.releaseRetryTimer.unref?.();
	}

	private async flushPendingReleases(includeExhausted = false): Promise<void> {
		this.clearReleaseRetryTimer();
		if (this.pendingReleaseAttempts.size === 0) return;
		if (!this.child) {
			this.pendingReleaseAttempts.clear();
			this.scheduleIdleShutdownIfEmpty();
			return;
		}
		for (const [staleJobId, attempts] of [...this.pendingReleaseAttempts.entries()]) {
			if (!includeExhausted && attempts >= MAX_RELEASE_RETRIES) continue;
			let ok = false;
			if (this.failNextReleaseCountForTests > 0) {
				this.failNextReleaseCountForTests -= 1;
			} else {
				ok = await this.sendCommand(["RELEASE", staleJobId]);
			}
			if (ok) {
				this.pendingReleaseAttempts.delete(staleJobId);
				continue;
			}
			if (!this.child) {
				this.pendingReleaseAttempts.clear();
				break;
			}
			const nextAttempts = Math.min(MAX_RELEASE_RETRIES, attempts + 1);
			this.pendingReleaseAttempts.set(staleJobId, nextAttempts);
			if (attempts < MAX_RELEASE_RETRIES && nextAttempts >= MAX_RELEASE_RETRIES) {
				warnJobHostUnavailableOnce(
					`RELEASE disarm retries exhausted after ${String(nextAttempts)} attempts (jobId=${staleJobId})`,
				);
			}
		}
		if (this.hasActiveReleaseRetries() && this.child) {
			this.scheduleReleaseRetry();
		}
		this.scheduleIdleShutdownIfEmpty();
	}

	async shutdownForTests(): Promise<void> {
		this.clearIdleTimer();
		this.clearReleaseRetryTimer();
		const active = this.child;
		this.child = undefined;
		this.starting = undefined;
		activeHostBinary = undefined;
		if (active) {
			this.shuttingDownIntentionally = true;
			setStreamEventLoopRef(active.stdin, true);
			setStreamEventLoopRef(active.stdout, true);
			await new Promise<void>((resolveDone) => {
				const timer = setTimeout(() => {
					try {
						active.kill();
					} catch {}
					resolveDone();
				}, 1000);
				timer.unref?.();
				active.once("close", () => {
					clearTimeout(timer);
					resolveDone();
				});
				try {
					active.stdin.end();
				} catch {
					clearTimeout(timer);
					resolveDone();
				}
			});
			this.shuttingDownIntentionally = false;
		}
		this.pendingReleaseAttempts.clear();
		this.failNextReleaseCountForTests = 0;
		this.failNextAssignForTests = false;
		this.delayNextAssignMsForTests = 0;
		lastSpawnFailureAtMs = 0;
		consecutiveSpawnFailures = 0;
		permanentlyUnavailable = false;
		injectedSpawnFailureForTests = false;
	}

	private clearIdleTimer(): void {
		if (!this.idleTimer) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private canIdleShutdown(): boolean {
		return (
			this.activeLeases === 0 &&
			this.pendingReleaseAttempts.size === 0 &&
			this.child !== undefined
		);
	}

	private scheduleIdleShutdownIfEmpty(): void {
		this.clearIdleTimer();
		this.syncEventLoopRefs();
		if (!this.canIdleShutdown()) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (!this.canIdleShutdown() || !this.child) return;
			const active = this.child;
			this.child = undefined;
			this.starting = undefined;
			activeHostBinary = undefined;
			this.shuttingDownIntentionally = true;
			try {
				active.stdin.end();
			} catch {}
		}, JOB_HOST_IDLE_SHUTDOWN_MS);
		this.idleTimer.unref?.();
	}

	private async ensureStarted(): Promise<JobHostChild | null> {
		if (this.child && this.child.exitCode === null && !this.child.killed) {
			return this.child;
		}
		if (this.starting) return this.starting;
		this.starting = this.spawnHost();
		const started = await this.starting;
		this.starting = undefined;
		return started;
	}

	private async spawnHost(): Promise<JobHostChild | null> {
		const binary = resolveVerifiedPrebuiltBinary();
		if (!binary) return null;
		this.shuttingDownIntentionally = false;
		return new Promise<JobHostChild | null>((resolveHost) => {
			let proc: JobHostChild;
			try {
				proc = spawn(binary.path, [], {
					detached: false,
					stdio: ["pipe", "pipe", "ignore"],
					windowsHide: true,
				});
			} catch (err) {
				recordSpawnFailure(
					err instanceof Error ? `helper spawn failed: ${err.message}` : "helper spawn failed",
				);
				resolveHost(null);
				return;
			}

			let readyResolved = false;
			this.lineBuffer = "";
			const startupTimer = setTimeout(() => {
				if (readyResolved) return;
				readyResolved = true;
				recordSpawnFailure("helper timed out waiting for READY");
				try {
					proc.kill();
				} catch {}
				resolveHost(null);
			}, 3000);
			startupTimer.unref?.();

			const reset = (reason: string) => {
				clearTimeout(startupTimer);
				const wasActive = this.child === proc;
				if (wasActive) {
					this.child = undefined;
					this.starting = undefined;
					activeHostBinary = undefined;
					this.clearReleaseRetryTimer();
					this.pendingReleaseAttempts.clear();
				}
				for (const [, cb] of this.pending) cb(false);
				this.pending.clear();
				if (!readyResolved) {
					readyResolved = true;
					recordSpawnFailure(reason);
					resolveHost(null);
				} else if (!this.shuttingDownIntentionally && wasActive) {
					warnJobHostUnavailableOnce(reason);
				}
			};

			proc.once("error", (err) => reset(`helper error: ${err.message}`));
			proc.stdin.on("error", (err) => {
				reset(`helper stdin error: ${err.message}`);
			});
			proc.once("exit", (code, sig) =>
				reset(`helper exited unexpectedly (code=${String(code)}, signal=${String(sig)})`),
			);
			proc.stdout.setEncoding("utf8");
			proc.stdout.on("data", (chunk: string) => {
				this.lineBuffer += chunk;
				let newlineIdx = this.lineBuffer.indexOf("\n");
				while (newlineIdx !== -1) {
					const rawLine = this.lineBuffer.slice(0, newlineIdx).replace(/\r$/, "");
					this.lineBuffer = this.lineBuffer.slice(newlineIdx + 1);
					newlineIdx = this.lineBuffer.indexOf("\n");
					if (!readyResolved && rawLine.startsWith("READY\t")) {
						const reportedSha256 = rawLine.slice("READY\t".length).trim().toLowerCase();
						if (reportedSha256 !== binary.sha256) {
							readyResolved = true;
							clearTimeout(startupTimer);
							recordSpawnFailure("helper image SHA-256 mismatch at startup");
							try {
								proc.kill();
							} catch {}
							resolveHost(null);
							return;
						}
						readyResolved = true;
						clearTimeout(startupTimer);
						lastSpawnFailureAtMs = 0;
						consecutiveSpawnFailures = 0;
						activeHostBinary = binary;
						this.child = proc;
						proc.unref();
						this.syncEventLoopRefs();
						resolveHost(proc);
						continue;
					}
					const tabIdx = rawLine.indexOf("\t");
					if (tabIdx === -1) continue;
					const reqId = rawLine.slice(0, tabIdx);
					const status = rawLine.slice(tabIdx + 1);
					const cb = this.pending.get(reqId);
					if (cb) {
						this.pending.delete(reqId);
						this.syncEventLoopRefs();
						cb(status === "OK");
					}
				}
			});
		});
	}

	private async sendCommand(fields: string[]): Promise<boolean> {
		let host: JobHostChild | null;
		try {
			host = await this.ensureStarted();
		} catch (err) {
			warnJobHostUnavailableOnce(err instanceof Error ? err.message : "ensureStarted failed");
			return false;
		}
		if (!host || !host.stdin.writable) return false;
		const reqId = String(++this.nextReqId);
		return new Promise<boolean>((resolveCmd) => {
			const timer = setTimeout(() => {
				if (this.pending.delete(reqId)) {
					this.syncEventLoopRefs();
					resolveCmd(false);
				}
			}, 5000);
			timer.unref?.();
			this.pending.set(reqId, (ok) => {
				clearTimeout(timer);
				this.syncEventLoopRefs();
				resolveCmd(ok);
			});
			this.syncEventLoopRefs();
			try {
				host.stdin.write(`${reqId}\t${fields.join("\t")}\n`, (err) => {
					if (!err) return;
					if (this.pending.delete(reqId)) {
						clearTimeout(timer);
						this.syncEventLoopRefs();
						warnJobHostUnavailableOnce(`helper stdin write failed: ${err.message}`);
						resolveCmd(false);
					}
				});
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(reqId);
				this.syncEventLoopRefs();
				warnJobHostUnavailableOnce(
					err instanceof Error ? `helper stdin write threw: ${err.message}` : "helper stdin write threw",
				);
				resolveCmd(false);
			}
		});
	}
}

const sharedJobHost = new SharedWindowsJobHost();

export async function prewarmWindowsJobHost(): Promise<boolean> {
	return sharedJobHost.prewarm();
}

export function armWindowsJobObject(
	targetPid: number,
	options: { killOnParentDeath?: boolean } = {},
): WindowsJobObjectLease | undefined {
	if (process.platform !== "win32" || !Number.isFinite(targetPid) || targetPid <= 0) {
		return undefined;
	}
	return sharedJobHost.acquireLease(targetPid, options.killOnParentDeath === true);
}

export function getLockedJobHostBinaryInfoForTests():
	| { readonly path: string; readonly sha256: string }
	| undefined {
	return activeHostBinary
		? { path: activeHostBinary.path, sha256: activeHostBinary.sha256 }
		: undefined;
}

export function getWindowsJobHostStateForTests(): ReturnType<SharedWindowsJobHost["getStateForTests"]> {
	return sharedJobHost.getStateForTests();
}

export function injectNextWindowsJobReleaseFailureForTests(count = 1): void {
	sharedJobHost.injectNextReleaseFailureForTests(count);
}

export function injectNextWindowsJobAssignFailureForTests(): void {
	sharedJobHost.injectNextAssignFailureForTests();
}

export function injectNextWindowsJobSpawnFailureForTests(expireCooldown = false): void {
	injectedSpawnFailureForTests = true;
	if (expireCooldown && lastSpawnFailureAtMs > 0) {
		lastSpawnFailureAtMs = Date.now() - SPAWN_RETRY_BACKOFF_MS - 1;
	}
}

export function delayNextWindowsJobAssignForTests(delayMs: number): void {
	sharedJobHost.delayNextAssignForTests(delayMs);
}

export async function shutdownWindowsJobHostForTests(): Promise<void> {
	await sharedJobHost.shutdownForTests();
}
