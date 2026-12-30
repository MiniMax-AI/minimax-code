const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
} as const;

// ─── SSE writer wrapper used by the streaming routes ───────────────────
export class SseWriter {
  private readonly encoder = new TextEncoder();
  private closed = false;

  constructor(private readonly controller: ReadableStreamDefaultController<Uint8Array>) {}

  write(data: string): void {
    if (this.closed) return;
    try {
      this.controller.enqueue(this.encoder.encode(encodeSSEData(data)));
    } catch {
      this.closed = true;
    }
  }

  writeJson(value: unknown): void {
    this.write(JSON.stringify(value));
  }

  writeEvent(data: string, options?: { id?: string; event?: string }): void {
    if (this.closed) return;
    try {
      this.controller.enqueue(this.encoder.encode(encodeSSEEvent(data, options)));
    } catch {
      this.closed = true;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.controller.close();
    } catch {
      // Consumer may have cancelled the stream.
    }
  }
}

export function splitPath(pathname: string): string[] {
  return pathname.split('/').filter(Boolean);
}

function publicJsonReplacer(key: string, value: unknown): unknown {
  if (key === 'stack') return undefined;
  if (value instanceof Error) return { name: value.name, message: value.message };
  return value;
}

export function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data, publicJsonReplacer), {
    status: init?.status ?? 200,
    statusText: init?.statusText,
    headers: { ...JSON_HEADERS, ...(init?.headers ?? {}) },
  });
}

export function notFound(pathname: string): Response {
  return json({ error: `Local runtime route not found: ${pathname}` }, { status: 404 });
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = (await request.json()) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readString(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readVisibility(data: Record<string, unknown>): 'visible' | 'hidden' | undefined {
  const value = data.visibility;
  return value === 'visible' || value === 'hidden' ? value : undefined;
}

export function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readRequestedFramework(data: Record<string, unknown>): string | undefined {
  const raw = data.frameworkType ?? data.framework_type ?? data.engine;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export function buildGeneratedAgentName(): string {
  const random =
    globalThis.crypto?.randomUUID?.().replaceAll('-', '').slice(0, 12) ??
    `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.slice(0, 12);
  return `agent-${random}`;
}

export function isValidLocalAgentName(name: string): boolean {
  return /^[a-z][a-z0-9_-]*$/.test(name);
}

export function splitModelId(model: string): [string | undefined, string | undefined] {
  // Split at the FIRST slash only and keep the remainder as the model id:
  // custom model ids may themselves contain slashes (OpenRouter-style
  // vendor/model). Aligned with parseModelKey / parseSourceQualifiedModelKey;
  // behavior is unchanged for all zero- and one-slash inputs.
  const slash = model.indexOf('/');
  if (slash < 0) return [model || undefined, undefined];
  return [model.slice(0, slash) || undefined, model.slice(slash + 1) || undefined];
}

export function readFirstString(data: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function encodeSSEData(data: string): string {
  return `data: ${data.replace(/\r\n|\r|\n/g, '\ndata: ')}\n\n`;
}

function encodeSSEEvent(data: string, options?: { id?: string; event?: string }): string {
  const lines: string[] = [];
  if (options?.id) lines.push(`id: ${options.id}`);
  if (options?.event) lines.push(`event: ${options.event}`);
  lines.push(`data: ${data.replace(/\r\n|\r|\n/g, '\ndata: ')}`);
  return `${lines.join('\n')}\n\n`;
}

export function makeId(prefix: string): string {
  const random =
    globalThis.crypto?.randomUUID?.().replaceAll('-', '') ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `${prefix}_${random}`;
}

export function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

// ─── Config sanitization (mask secrets in API responses) ───────────────
// Generic over the runtime config shape so the helpers compile here
// without importing `LocalRuntimeConfig` (keeps this file dependency-free
// against the host's type surface).
export function sanitizeConfig<T extends { provider?: unknown }>(
  config: T,
): Record<string, unknown> {
  return {
    ...sanitizeRecord(config),
    provider: sanitizeProviderConfig((config.provider ?? {}) as Record<string, unknown>),
  };
}

export function sanitizeProviderConfig(provider: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(provider).map(([providerId, providerConfig]) => [
      providerId,
      sanitizeRecord(providerConfig as Record<string, unknown>),
    ]),
  );
}

function sanitizeRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, sanitizeConfigValue(key, value)]),
  );
}

export function sanitizeConfigValue(key: string, value: unknown): unknown {
  if (isSensitiveKey(key)) {
    return typeof value === 'string' ? maskSecret(value) : '****';
  }
  if (typeof value === 'string') {
    return maskUrlCredentials(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeConfigValue(key, item));
  }
  if (value && typeof value === 'object') {
    if (key === 'headers') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([headerKey, headerValue]) => [
          headerKey,
          typeof headerValue === 'string' ? maskSecret(headerValue) : '****',
        ]),
      );
    }
    return sanitizeRecord(value as Record<string, unknown>);
  }
  return value;
}

function isSensitiveKey(key: string): boolean {
  return /api[-_]?key|token|secret|authorization|password|credential/i.test(key);
}

function maskSecret(value: string): string {
  return value.length > 8 ? `${value.slice(0, 4)}****${value.slice(-4)}` : '****';
}

function maskUrlCredentials(value: string): string {
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return value;
    if (url.username) url.username = '****';
    if (url.password) url.password = '****';
    return url.toString();
  } catch {
    return value;
  }
}
