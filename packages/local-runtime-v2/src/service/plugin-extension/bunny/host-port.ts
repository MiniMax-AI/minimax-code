import type { InvocationIdentity } from '../host/contracts.js';
import type { Json } from '@mavis/shared/plugin-extension';
import { ExtensionServiceError } from '../errors.js';
import type { CallBoundary } from '../services/call-boundary.js';
import { EXTENSION_DIAGNOSTICS } from '../sdk/diagnostics.js';
import type { BunnyNavigateTarget, ExtensionBunny } from './contracts.js';
import type { ExtensionBunnyPort } from './port-contract.js';
import { BUNNY_DOMAIN, type BunnyCall } from './realm-context.js';

type BunnyCallIdentity = Pick<
  InvocationIdentity,
  'kind' | 'sessionId' | 'pluginId' | 'slot' | 'key' | 'acceptedAtMs' | 'visibleToken'
>;

export function createBunnyCalls(boundary: CallBoundary) {
  let port: ExtensionBunnyPort | undefined;
  return {
    bindBunnyPort(next: ExtensionBunnyPort) {
      port = next;
    },
    callBunny(callId: string, name: BunnyCall, args: readonly Json[]) {
      const method = name.slice(BUNNY_DOMAIN.length + 1);
      return boundary.run({ callId, domain: BUNNY_DOMAIN, method }, async (invocation) =>
        dispatchBunnyCall(port, toBunnyCallIdentity(invocation), name, args),
      );
    },
  };
}

function toBunnyCallIdentity(invocation: {
  readonly origin: {
    readonly sessionId: string;
    readonly pluginId: string;
    readonly slot?: string;
    readonly key?: string;
  };
  readonly kind: InvocationIdentity['kind'];
  readonly acceptedAtMs?: number;
  readonly visibleToken?: string;
}): BunnyCallIdentity {
  const { origin, kind, acceptedAtMs, visibleToken } = invocation;
  return {
    sessionId: origin.sessionId,
    pluginId: origin.pluginId,
    kind,
    ...(origin.slot !== undefined ? { slot: origin.slot } : {}),
    ...(origin.key !== undefined ? { key: origin.key } : {}),
    ...(acceptedAtMs !== undefined ? { acceptedAtMs } : {}),
    ...(visibleToken !== undefined ? { visibleToken } : {}),
  };
}

function navigationTarget(value: Json | undefined): BunnyNavigateTarget {
  const target = value as BunnyNavigateTarget;
  switch (target?.kind) {
    case 'matter':
      if (typeof target.spaceId === 'string' && target.spaceId)
        return { kind: 'matter', spaceId: target.spaceId };
      break;
    case 'assignment':
      if (typeof target.taskSessionId === 'string' && target.taskSessionId)
        return { kind: 'assignment', taskSessionId: target.taskSessionId };
      break;
    case 'message':
      if (typeof target.messageId === 'string' && target.messageId)
        return { kind: 'message', messageId: target.messageId };
  }
  throw new TypeError('Invalid Bunny navigation target');
}

function navigateOrigin(
  identity: Pick<BunnyCallIdentity, 'slot' | 'key' | 'acceptedAtMs' | 'visibleToken'>,
): Parameters<ExtensionBunnyPort['navigate']>[3] {
  const origin = {
    ...(identity.slot !== undefined ? { slot: identity.slot } : {}),
    ...(identity.key !== undefined ? { key: identity.key } : {}),
    ...(identity.acceptedAtMs !== undefined ? { acceptedAtMs: identity.acceptedAtMs } : {}),
    ...(identity.visibleToken !== undefined ? { visibleToken: identity.visibleToken } : {}),
  };
  return Object.keys(origin).length > 0 ? origin : undefined;
}

function dispatchBunnyNavigate(
  port: ExtensionBunnyPort | undefined,
  identity: BunnyCallIdentity,
  arg: Json | undefined,
): Promise<Json> | Json {
  const { kind, sessionId, pluginId } = identity;
  if (kind !== 'press' && kind !== 'input' && kind !== 'select') {
    throw new ExtensionServiceError(
      'GESTURE_REQUIRED',
      EXTENSION_DIAGNOSTICS.GESTURE_REQUIRED.message,
    );
  }
  if (!port) return { navigated: false };
  return port.navigate(sessionId, pluginId, navigationTarget(arg), navigateOrigin(identity));
}

export async function dispatchBunnyCall(
  port: ExtensionBunnyPort | undefined,
  identity: BunnyCallIdentity,
  method: BunnyCall,
  [arg]: readonly Json[],
): Promise<Json> {
  if (method === 'bunny.navigate') {
    return dispatchBunnyNavigate(port, identity, arg);
  }
  if (!port) return [];
  const { sessionId } = identity;
  const read = () => {
    switch (method) {
      case 'bunny.matters':
        return port.matters(sessionId);
      case 'bunny.assignments':
        return port.assignments(sessionId, arg as Parameters<ExtensionBunny['assignments']>[0]);
      case 'bunny.ledger':
        return port.ledger(sessionId, arg as Parameters<ExtensionBunny['ledger']>[0]);
      case 'bunny.schedules':
        return port.schedules(sessionId);
      case 'bunny.artifacts':
        return port.artifacts(sessionId, arg as Parameters<ExtensionBunny['artifacts']>[0]);
      case 'bunny.search':
        return port.search(sessionId, arg as Parameters<ExtensionBunny['search']>[0]);
    }
  };
  // `host-port.ts` is imported by the unpacked test Worker (`asarUnpack`), whereas `json-value.ts`
  // is main-thread only (`contracts.ts:408`), so avoid importing `../json-value.js` here.
  return JSON.parse(JSON.stringify(await read())) as Json;
}
