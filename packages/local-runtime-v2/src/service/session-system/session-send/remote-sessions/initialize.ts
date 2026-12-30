import {
  CloudSessionReader,
  RcSessionReader,
  type CloudSessionReaderOptions,
  type LocalRemoteMessageSend,
  type LocalRemoteSessionHost,
  type LocalSshSessionRead,
} from '@mavis/agent-tools/desktop';

import {
  createPeerRuntimeRegistry,
  PEER_RUNTIME_ERROR_CODES,
  PeerRuntimeError,
  type PeerRuntimeHost,
} from '../../../peer-runtime/index.js';
import { createRcDeviceSource } from './rc-device-source.js';
import { RemoteSessionReader } from './remote-session-reader.js';
import { createSshDeviceSource } from './ssh-device-source.js';

function mapPeerErrorToBrokerError(error: unknown): Error {
  if (error instanceof Error && error.name === 'AbortError') {
    return Object.assign(new Error('aborted'), { code: 'aborted' });
  }
  if (error instanceof PeerRuntimeError) {
    if (error.code === PEER_RUNTIME_ERROR_CODES.UNAVAILABLE) {
      return Object.assign(new Error(error.message), { code: 'ssh_not_connected' });
    }
    return Object.assign(new Error(error.message), { code: 'request_failed' });
  }
  return Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
    code: 'request_failed',
  });
}

function readHttpFailureResponse(error: unknown): { status: number; body: unknown } | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const body = (error as { body?: unknown }).body ?? {
      key: (error as { key?: unknown; code?: unknown }).key ?? (error as { code?: unknown }).code,
      message: error instanceof Error ? error.message : String(error),
    };
    return { status, body };
  }
  return undefined;
}

/**
 * Implements LocalRemoteSessionHost over the typed PeerRuntimeRegistry (no method/URL whitelist,
 * no workspace_mismatch lock, and automatic wake of enabled SSH hosts on read/send).
 */
async function dispatchSshSessionRead(
  client: Awaited<ReturnType<ReturnType<typeof createPeerRuntimeRegistry>['client']>>,
  read: LocalSshSessionRead,
  callOpts: { signal: AbortSignal } | undefined,
) {
  if (read.method === 'ListProjectSessions') {
    return client.listProjectSessions(
      {
        workspaceDir: read.workspaceDir,
        ...(read.agentName ? { agentName: read.agentName } : {}),
        ...(read.limit !== undefined ? { limit: read.limit } : {}),
        ...(read.cursor ? { cursor: read.cursor } : {}),
      },
      callOpts,
    );
  }
  if (read.method === 'GetSession') {
    return client.getSession({ id: read.sessionId }, callOpts);
  }
  return client.getMessages(
    {
      id: read.sessionId,
      ...(read.limit !== undefined ? { limit: read.limit } : {}),
      ...(read.before ? { before: read.before } : {}),
    },
    callOpts,
  );
}

function createPeerBackedSshSessionHost(
  peerHost: PeerRuntimeHost,
  fallbackHost?: LocalRemoteSessionHost,
): LocalRemoteSessionHost {
  const registry = createPeerRuntimeRegistry(peerHost);
  return {
    async listSshProjects(signal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      const runtimes = await peerHost.list(signal);
      return runtimes.map((rt) => ({
        runtimeId: rt.runtimeId,
        name: rt.name,
        host: rt.hostDisplayName ?? rt.host,
        workspaceDir: rt.workspaceDir,
        connected: rt.connected || rt.state !== 'disabled',
        ...(rt.connected ? {} : { state: rt.state ?? 'disconnected' }),
      }));
    },
    async readSsh(runtimeId: string, read: LocalSshSessionRead, signal?: AbortSignal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      try {
        const client = await registry!.client(runtimeId, { connectIfEnabled: true });
        const body = await dispatchSshSessionRead(client, read, signal ? { signal } : undefined);
        return { status: 200, body };
      } catch (error) {
        const httpFailure = readHttpFailureResponse(error);
        if (httpFailure) return httpFailure;
        throw mapPeerErrorToBrokerError(error);
      }
    },
    async sendSsh(runtimeId: string, send: LocalRemoteMessageSend, signal?: AbortSignal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      try {
        const client = await registry!.client(runtimeId, { connectIfEnabled: true });
        const body = await client.sendRemoteMessage(
          {
            id: send.sessionId,
            content: send.content,
            sender: {
              sessionId: send.sender.sessionId,
              ...(send.sender.deviceName ? { deviceName: send.sender.deviceName } : {}),
              ...(send.sender.agentName ? { agentName: send.sender.agentName } : {}),
              ...(send.sender.title ? { title: send.sender.title } : {}),
            },
            ...(send.delivery ? { delivery: send.delivery } : {}),
            ...(send.idempotencyKey ? { idempotencyKey: send.idempotencyKey } : {}),
          },
          signal ? { signal } : undefined,
        );
        return { status: 200, body };
      } catch (error) {
        const httpFailure = readHttpFailureResponse(error);
        if (httpFailure) return httpFailure;
        throw mapPeerErrorToBrokerError(error);
      }
    },
    getRemoteControlDeviceId: (signal) =>
      fallbackHost?.getRemoteControlDeviceId
        ? fallbackHost.getRemoteControlDeviceId(signal)
        : Promise.resolve(undefined),
  };
}

/**
 * The host-wide reader behind `session list/get/messages` with a non-local
 * source. SSH prefers the typed PeerRuntimeHost channel and falls back to
 * LocalRemoteSessionHost in isolated tests; Remote Control and cloud use the
 * managed login, and Remote Control also needs the host's RC device id.
 */
export function createRemoteSessionReader(input: {
  readonly login: CloudSessionReaderOptions;
  readonly host?: LocalRemoteSessionHost;
  readonly peerRuntimeHost?: PeerRuntimeHost;
}): RemoteSessionReader {
  const sshHost = input.peerRuntimeHost
    ? createPeerBackedSshSessionHost(input.peerRuntimeHost, input.host)
    : input.host;
  return new RemoteSessionReader({
    ssh: createSshDeviceSource(sshHost),
    rc: createRcDeviceSource({ reader: new RcSessionReader(input.login), host: input.host }),
    cloud: new CloudSessionReader(input.login),
  });
}
