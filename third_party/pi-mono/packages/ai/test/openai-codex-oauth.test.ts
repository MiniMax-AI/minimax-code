import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	loginOpenAICodex,
	loginOpenAICodexDeviceCode,
	openaiCodexOAuthProvider,
	refreshOpenAICodexToken,
} from "../src/utils/oauth/openai-codex.ts";

function jsonResponse(body: unknown, status: number = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function getUrl(input: unknown): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	if (input instanceof Request) return input.url;
	throw new Error(`Unsupported fetch input: ${String(input)}`);
}

function createAccessToken(accountId: string): string {
	const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64");
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: accountId,
			},
		}),
	).toString("base64");
	return `${header}.${payload}.signature`;
}

function deviceAuthPendingResponse(): Response {
	return jsonResponse(
		{
			error: {
				message: "Device authorization is pending. Please try again.",
				type: "invalid_request_error",
				param: null,
				code: "deviceauth_authorization_pending",
			},
		},
		403,
	);
}

describe("OpenAI Codex OAuth", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("uses the injected fetch for browser authorization code exchange", async () => {
		const accessToken = createAccessToken("account-browser");
		let authorizationUrl = "";
		const injectedFetch = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://auth.openai.com/oauth/token");
			expect(init?.method).toBe("POST");
			expect(init?.headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded" });
			const params = new URLSearchParams(String(init?.body));
			expect(params.get("grant_type")).toBe("authorization_code");
			expect(params.get("code")).toBe("oauth-code");
			return jsonResponse({
				access_token: accessToken,
				refresh_token: "refresh-token",
				expires_in: 3600,
			});
		});
		const globalFetch = vi.fn(async () => {
			throw new Error("global fetch should not be used");
		});
		vi.stubGlobal("fetch", globalFetch);

		await expect(
			loginOpenAICodex({
				onAuth: ({ url }) => {
					authorizationUrl = url;
				},
				onPrompt: async () => {
					throw new Error("Prompt should not be used");
				},
				onManualCodeInput: async () => {
					const state = new URL(authorizationUrl).searchParams.get("state");
					if (!state) throw new Error("Authorization state was not provided");
					return `http://localhost:1455/auth/callback?code=oauth-code&state=${state}`;
				},
				onSelect: async () => "browser",
				fetch: injectedFetch as typeof fetch,
			}),
		).resolves.toMatchObject({
			access: accessToken,
			refresh: "refresh-token",
			accountId: "account-browser",
		});

		expect(injectedFetch).toHaveBeenCalledTimes(1);
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("logs in with the OpenAI Codex device code flow", async () => {
		vi.useFakeTimers();
		const startTime = new Date("2026-05-20T00:00:00Z");
		vi.setSystemTime(startTime);

		const accessToken = createAccessToken("account-123");
		const deviceInfos: Array<{
			userCode: string;
			verificationUri: string;
			instructions?: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
		}> = [];
		const pollTimes: number[] = [];
		const pollResponses = [
			deviceAuthPendingResponse(),
			jsonResponse({
				authorization_code: "oauth-code",
				code_challenge: "device-code-challenge",
				code_verifier: "device-code-verifier",
			}),
		];

		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			const url = getUrl(input);

			if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
				expect(init?.method).toBe("POST");
				expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
				expect(JSON.parse(String(init?.body))).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
				return jsonResponse({
					device_auth_id: "device-auth-id",
					user_code: "ABCD-1234",
					interval: "5",
				});
			}

			if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
				pollTimes.push(Date.now());
				expect(init?.method).toBe("POST");
				expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
				expect(JSON.parse(String(init?.body))).toEqual({
					device_auth_id: "device-auth-id",
					user_code: "ABCD-1234",
				});
				const response = pollResponses.shift();
				if (!response) {
					throw new Error("Unexpected extra device auth poll");
				}
				return response;
			}

			if (url === "https://auth.openai.com/oauth/token") {
				expect(init?.method).toBe("POST");
				expect(init?.headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded" });
				const params = new URLSearchParams(String(init?.body));
				expect(params.get("grant_type")).toBe("authorization_code");
				expect(params.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
				expect(params.get("code")).toBe("oauth-code");
				expect(params.get("redirect_uri")).toBe("https://auth.openai.com/deviceauth/callback");
				expect(params.get("code_verifier")).toBe("device-code-verifier");
				return jsonResponse({
					access_token: accessToken,
					refresh_token: "refresh-token",
					expires_in: 3600,
				});
			}

			throw new Error(`Unexpected fetch URL: ${url}`);
		});

		vi.stubGlobal("fetch", fetchMock);

		const credentialsPromise = loginOpenAICodexDeviceCode({
			onDeviceCode: (info) => deviceInfos.push(info),
		});

		for (let i = 0; i < 5 && pollTimes.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(deviceInfos).toEqual([
			{
				userCode: "ABCD-1234",
				verificationUri: "https://auth.openai.com/codex/device",
				intervalSeconds: 5,
				expiresInSeconds: 900,
			},
		]);
		expect(pollTimes).toEqual([startTime.getTime()]);

		await vi.advanceTimersByTimeAsync(4999);
		expect(pollTimes).toEqual([startTime.getTime()]);

		await vi.advanceTimersByTimeAsync(1);
		await expect(credentialsPromise).resolves.toMatchObject({
			access: accessToken,
			refresh: "refresh-token",
			expires: startTime.getTime() + 5000 + 3600 * 1000,
			accountId: "account-123",
		});
		expect(pollTimes).toEqual([startTime.getTime(), startTime.getTime() + 5000]);
	});

	it("offers browser login first and uses the selected OpenAI Codex device code flow", async () => {
		const accessToken = createAccessToken("account-456");
		const selectPrompts: Array<{
			message: string;
			options: Array<{ id: string; label: string }>;
		}> = [];
		const deviceInfos: Array<{
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
		}> = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				const url = getUrl(input);
				if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
					expect(JSON.parse(String(init?.body))).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
					return jsonResponse({
						device_auth_id: "device-auth-id",
						user_code: "WXYZ-7890",
						interval: "5",
					});
				}
				if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
					return jsonResponse({
						authorization_code: "oauth-code",
						code_challenge: "device-code-challenge",
						code_verifier: "device-code-verifier",
					});
				}
				if (url === "https://auth.openai.com/oauth/token") {
					return jsonResponse({
						access_token: accessToken,
						refresh_token: "refresh-token",
						expires_in: 3600,
					});
				}
				throw new Error(`Unexpected fetch URL: ${url}`);
			}),
		);

		await expect(
			openaiCodexOAuthProvider.login({
				onAuth: () => {
					throw new Error("Browser login should not start");
				},
				onDeviceCode: (info) => deviceInfos.push(info),
				onPrompt: async () => {
					throw new Error("Prompt should not be used");
				},
				onSelect: async (prompt) => {
					selectPrompts.push(prompt);
					return "device_code";
				},
			}),
		).resolves.toMatchObject({
			access: accessToken,
			refresh: "refresh-token",
			accountId: "account-456",
		});

		expect(selectPrompts).toEqual([
			{
				message: "Select OpenAI Codex login method:",
				options: [
					{ id: "browser", label: "Browser login (default)" },
					{ id: "device_code", label: "Device code login (headless)" },
				],
			},
		]);
		expect(deviceInfos).toEqual([
			{
				userCode: "WXYZ-7890",
				verificationUri: "https://auth.openai.com/codex/device",
				intervalSeconds: 5,
				expiresInSeconds: 900,
			},
		]);
	});

	it("refreshes tokens through the injected fetch implementation", async () => {
		const accessToken = createAccessToken("account-refresh");
		const injectedFetch = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
			expect(getUrl(input)).toBe("https://auth.openai.com/oauth/token");
			expect(init?.method).toBe("POST");
			expect(init?.headers).toMatchObject({ "Content-Type": "application/x-www-form-urlencoded" });
			const params = new URLSearchParams(String(init?.body));
			expect(params.get("grant_type")).toBe("refresh_token");
			expect(params.get("refresh_token")).toBe("refresh-token");
			return jsonResponse({
				access_token: accessToken,
				refresh_token: "next-refresh-token",
				expires_in: 3600,
			});
		});
		const globalFetch = vi.fn(async () => {
			throw new Error("global fetch should not be used");
		});
		vi.stubGlobal("fetch", globalFetch);

		await expect(refreshOpenAICodexToken("refresh-token", injectedFetch as typeof fetch)).resolves.toMatchObject({
			access: accessToken,
			refresh: "next-refresh-token",
			accountId: "account-refresh",
		});
		expect(injectedFetch).toHaveBeenCalledTimes(1);
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("cancels when OpenAI Codex login method selection is cancelled", async () => {
		await expect(
			openaiCodexOAuthProvider.login({
				onAuth: () => {},
				onDeviceCode: () => {},
				onPrompt: async () => "",
				onSelect: async () => undefined,
			}),
		).rejects.toThrow("Login cancelled");
	});

	it("cancels the OpenAI Codex device code flow while waiting", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const pollTimes: number[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				const url = getUrl(input);
				if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
					expect(JSON.parse(String(init?.body))).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
					return jsonResponse({
						device_auth_id: "device-auth-id",
						user_code: "ABCD-1234",
						interval: "5",
					});
				}
				if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
					pollTimes.push(Date.now());
					return deviceAuthPendingResponse();
				}
				throw new Error(`Unexpected fetch URL: ${url}`);
			}),
		);

		const credentialsPromise = loginOpenAICodexDeviceCode({
			onDeviceCode: () => {},
			signal: controller.signal,
		});
		const rejectionPromise = credentialsPromise.then(
			() => new Error("Expected login to fail"),
			(error: unknown) => error,
		);

		for (let i = 0; i < 5 && pollTimes.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(pollTimes).toHaveLength(1);

		controller.abort();
		const rejection = await rejectionPromise;
		expect(rejection).toBeInstanceOf(Error);
		expect((rejection as Error).message).toBe("Login cancelled");
	});

	it("times out the OpenAI Codex device code flow after 15 minutes", async () => {
		vi.useFakeTimers();
		const pollTimes: number[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
				const url = getUrl(input);
				if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
					expect(JSON.parse(String(init?.body))).toEqual({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
					return jsonResponse({
						device_auth_id: "device-auth-id",
						user_code: "ABCD-1234",
						interval: "60",
					});
				}
				if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
					pollTimes.push(Date.now());
					return deviceAuthPendingResponse();
				}
				throw new Error(`Unexpected fetch URL: ${url}`);
			}),
		);

		const credentialsPromise = loginOpenAICodexDeviceCode({
			onDeviceCode: () => {},
		});
		const rejectionPromise = credentialsPromise.then(
			() => new Error("Expected login to fail"),
			(error: unknown) => error,
		);

		for (let i = 0; i < 5 && pollTimes.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(pollTimes).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
		const rejection = await rejectionPromise;
		expect(rejection).toBeInstanceOf(Error);
		expect((rejection as Error).message).toBe("Device flow timed out");
	});

	it("treats OpenAI Codex device auth 403 and 404 responses as pending", async () => {
		vi.useFakeTimers();
		const accessToken = createAccessToken("account-403-404");
		const pollTimes: number[] = [];
		const pollResponses = [
			jsonResponse({ error: "access_denied", error_description: "denied" }, 403),
			new Response("not ready", { status: 404, headers: { "Content-Type": "text/plain" } }),
			jsonResponse({
				authorization_code: "oauth-code",
				code_challenge: "device-code-challenge",
				code_verifier: "device-code-verifier",
			}),
		];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown): Promise<Response> => {
				const url = getUrl(input);
				if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
					return jsonResponse({
						device_auth_id: "device-auth-id",
						user_code: "ABCD-1234",
						interval: "1",
					});
				}
				if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
					pollTimes.push(Date.now());
					const response = pollResponses.shift();
					if (!response) {
						throw new Error("Unexpected extra device auth poll");
					}
					return response;
				}
				if (url === "https://auth.openai.com/oauth/token") {
					return jsonResponse({
						access_token: accessToken,
						refresh_token: "refresh-token",
						expires_in: 3600,
					});
				}
				throw new Error(`Unexpected fetch URL: ${url}`);
			}),
		);

		const credentialsPromise = loginOpenAICodexDeviceCode({
			onDeviceCode: () => {},
		});

		for (let i = 0; i < 5 && pollTimes.length === 0; i++) {
			await vi.advanceTimersByTimeAsync(0);
		}
		await vi.advanceTimersByTimeAsync(1000);
		await vi.advanceTimersByTimeAsync(1000);

		await expect(credentialsPromise).resolves.toMatchObject({
			access: accessToken,
			refresh: "refresh-token",
			accountId: "account-403-404",
		});
		expect(pollTimes).toHaveLength(3);
	});

	it("includes the response body in OpenAI Codex device auth poll failures", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: unknown): Promise<Response> => {
				const url = getUrl(input);
				if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
					return jsonResponse({
						device_auth_id: "device-auth-id",
						user_code: "ABCD-1234",
						interval: "5",
					});
				}
				if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
					return jsonResponse({ error: "server_error", error_description: "try again later" }, 500);
				}
				throw new Error(`Unexpected fetch URL: ${url}`);
			}),
		);

		await expect(
			loginOpenAICodexDeviceCode({
				onDeviceCode: () => {},
			}),
		).rejects.toThrow(
			'OpenAI Codex device auth failed with status 500: {"error":"server_error","error_description":"try again later"}',
		);
	});

	it("does not write token refresh failures to stderr", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal(
			"fetch",
			vi.fn(async (): Promise<Response> => {
				return new Response(
					JSON.stringify({
						error: {
							message: "Could not validate your token. Please try signing in again.",
							type: "invalid_request_error",
						},
					}),
					{ status: 401, statusText: "Unauthorized", headers: { "Content-Type": "application/json" } },
				);
			}),
		);

		await expect(refreshOpenAICodexToken("invalid-refresh-token")).rejects.toThrow(
			/OpenAI Codex token refresh failed \(401\).*Could not validate your token/,
		);
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("rejects immediately without calling onAuth when requireLocalCallback is true and port 1455 is in use", async () => {
		const blocker = await occupyPort1455();
		const onAuth = vi.fn();
		const onPrompt = vi.fn(async () => "unused");
		try {
			await expect(
				loginOpenAICodex({
					onAuth,
					onPrompt,
					requireLocalCallback: true,
				}),
			).rejects.toMatchObject({ code: "EADDRINUSE" });
			expect(onAuth).not.toHaveBeenCalled();
			expect(onPrompt).not.toHaveBeenCalled();
		} finally {
			await closeServer(blocker);
		}
	});

	it("keeps manual fallback compatibility when requireLocalCallback is false and port 1455 is in use", async () => {
		const blocker = await occupyPort1455();
		const accessToken = createAccessToken("account-fallback");
		let authorizationUrl = "";
		const onAuth = vi.fn(({ url }: { url: string }) => {
			authorizationUrl = url;
		});
		const onPrompt = vi.fn(async () => {
			const state = new URL(authorizationUrl).searchParams.get("state");
			return `http://localhost:1455/auth/callback?code=fallback-code&state=${state}`;
		});
		const injectedFetch = vi.fn(async (): Promise<Response> =>
			jsonResponse({
				access_token: accessToken,
				refresh_token: "refresh-fallback",
				expires_in: 3600,
			}),
		);
		try {
			await expect(
				loginOpenAICodex({
					onAuth,
					onPrompt,
					fetch: injectedFetch as typeof fetch,
				}),
			).resolves.toMatchObject({
				access: accessToken,
				refresh: "refresh-fallback",
				accountId: "account-fallback",
			});
			expect(onAuth).toHaveBeenCalledTimes(1);
			expect(onPrompt).toHaveBeenCalledTimes(1);
		} finally {
			await closeServer(blocker);
		}
	});

	it("forwards callbacks.signal through provider browser login to token exchange", async () => {
		const controller = new AbortController();
		let authorizationUrl = "";
		let seenSignal: AbortSignal | null | undefined;
		const injectedFetch = vi.fn(async (_input: unknown, init?: RequestInit): Promise<Response> => {
			seenSignal = init?.signal;
			controller.abort();
			throw new DOMException("Aborted", "AbortError");
		});

		await expect(
			openaiCodexOAuthProvider.login({
				onSelect: async () => "browser",
				onAuth: ({ url }) => {
					authorizationUrl = url;
				},
				onDeviceCode: () => {},
				onPrompt: async () => {
					throw new Error("Prompt should not be used");
				},
				onManualCodeInput: async () => {
					const state = new URL(authorizationUrl).searchParams.get("state");
					return `http://localhost:1455/auth/callback?code=abort-code&state=${state}`;
				},
				signal: controller.signal,
				fetch: injectedFetch as typeof fetch,
			}),
		).rejects.toThrow("Login cancelled");

		expect(seenSignal).toBe(controller.signal);
	});

	it("does not leak port 1455 when aborted during PKCE generation before onAuth", async () => {
		const controller = new AbortController();
		const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		const digestSpy = vi
			.spyOn(globalThis.crypto.subtle, "digest")
			.mockImplementationOnce(async (...args) => {
				const result = await originalDigest(...args);
				controller.abort();
				return result;
			});
		const onAuth = vi.fn();

		await expect(
			loginOpenAICodex({
				onAuth,
				onPrompt: async () => "unused",
				requireLocalCallback: true,
				signal: controller.signal,
			}),
		).rejects.toThrow("Login cancelled");

		expect(digestSpy).toHaveBeenCalledTimes(1);
		expect(onAuth).not.toHaveBeenCalled();

		// Verify port 1455 is free and can be bound by a subsequent strict-callback login
		const nextController = new AbortController();
		await expect(
			loginOpenAICodex({
				onAuth: () => {
					nextController.abort();
				},
				onPrompt: async () => "unused",
				requireLocalCallback: true,
				signal: nextController.signal,
			}),
		).rejects.toThrow("Login cancelled");
	});

	it("closes the local callback server if onAuth throws so port 1455 can be reused", async () => {
		await expect(
			loginOpenAICodex({
				onAuth: () => {
					throw new Error("Login cancelled");
				},
				onPrompt: async () => "unused",
				requireLocalCallback: true,
			}),
		).rejects.toThrow("Login cancelled");

		// Subsequent strict-callback login must be able to bind port 1455 without EADDRINUSE
		const nextController = new AbortController();
		const nextOnAuth = vi.fn(() => {
			nextController.abort();
		});
		await expect(
			loginOpenAICodex({
				onAuth: nextOnAuth,
				onPrompt: async () => "unused",
				requireLocalCallback: true,
				signal: nextController.signal,
			}),
		).rejects.toThrow("Login cancelled");
		expect(nextOnAuth).toHaveBeenCalledTimes(1);
	});
});

async function occupyPort1455(): Promise<Server | null> {
	const host = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
	const server = createServer();
	return new Promise((resolve, reject) => {
		server.once("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "EADDRINUSE") {
				resolve(null);
				return;
			}
			reject(err);
		});
		server.listen(1455, host, () => resolve(server));
	});
}

async function closeServer(server: Server | null): Promise<void> {
	if (!server) return;
	await new Promise<void>((resolve) => server.close(() => resolve()));
}
