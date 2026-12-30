import { isOrdinaryQuestionnaireResponseOrigin } from '@mavis/shared/questionnaire';
import { USER_TYPED_SOURCES } from '../contracts.js';

export interface UserTurnInitiatorPorts {
  readonly messages?: {
    resolveTurnSource?(
      sessionId: string,
      turnId: string,
    ): Promise<
      | {
          readonly source?: string;
          readonly sourceContext?: Readonly<Record<string, unknown>>;
        }
      | undefined
    >;
  };
  readonly inspection?: {
    activeTurnId?(sessionId: string): string | undefined;
    activeTurnProvenance?(sessionId: string):
      | {
          readonly source: string;
          readonly sourceContext?: Readonly<Record<string, unknown>>;
        }
      | undefined;
    turnIngressSource?(
      sessionId: string,
      turnId: string,
    ): Promise<
      | {
          readonly source?: string;
          readonly sourceContext?: Readonly<Record<string, unknown>>;
        }
      | undefined
    >;
    continuedFromTurnId?(sessionId: string, turnId: string): Promise<string | undefined>;
  };
}

/** Bound continuation-chain traversal so malformed metadata can never loop. */
const MAX_CONTINUATION_DEPTH = 8;

/** Sources that continue a previous Turn and inherit its initiator rather than starting a new one. */
const CONTINUATION_CHAIN_SOURCES = new Set([
  'turn-continuation',
  'background-task',
  'questionnaire',
]);

function isContinuationTurnSource(source: {
  readonly source?: string;
  readonly sourceContext?: Readonly<Record<string, unknown>>;
}): boolean {
  if (source.source && CONTINUATION_CHAIN_SOURCES.has(source.source)) return true;
  return isOrdinaryQuestionnaireResponseOrigin(source.sourceContext?.['origin']);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOriginTurnId(nested: unknown): string | undefined {
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return undefined;
  return readNonEmptyString((nested as Readonly<Record<string, unknown>>)['continuedFromTurnId']);
}

function liveContinuationOrigin(
  ports: UserTurnInitiatorPorts,
  sessionId: string,
  turnId: string,
): string | undefined {
  if (ports.inspection?.activeTurnId?.(sessionId) !== turnId) return undefined;
  const live = ports.inspection.activeTurnProvenance?.(sessionId);
  if (!live) return undefined;
  const nested = live.sourceContext?.['origin'];
  if (
    !CONTINUATION_CHAIN_SOURCES.has(live.source) &&
    !isOrdinaryQuestionnaireResponseOrigin(nested)
  ) {
    return undefined;
  }
  return (
    readNonEmptyString(live.sourceContext?.['continuedFromTurnId']) ?? readOriginTurnId(nested)
  );
}

interface EffectiveUserTurnOrigin {
  readonly source?: {
    readonly source?: string;
    readonly sourceContext?: Readonly<Record<string, unknown>>;
  };
  readonly originTurnId: string;
  readonly foundInMessages: boolean;
}

export async function resolveEffectiveUserTurnOrigin(
  ports: UserTurnInitiatorPorts,
  sessionId: string,
  turnId: string,
): Promise<EffectiveUserTurnOrigin | undefined> {
  const visited = new Set<string>();
  let currentTurnId: string | undefined = turnId;
  for (let depth = 0; currentTurnId && depth <= MAX_CONTINUATION_DEPTH; depth += 1) {
    if (visited.has(currentTurnId)) return undefined;
    visited.add(currentTurnId);
    const messageSource = await ports.messages?.resolveTurnSource?.(sessionId, currentTurnId);
    const source =
      messageSource ?? (await ports.inspection?.turnIngressSource?.(sessionId, currentTurnId));
    if (source && !isContinuationTurnSource(source)) {
      return { source, originTurnId: currentTurnId, foundInMessages: messageSource !== undefined };
    }
    const nextTurnId: string | undefined =
      liveContinuationOrigin(ports, sessionId, currentTurnId) ??
      (await ports.inspection?.continuedFromTurnId?.(sessionId, currentTurnId));
    if (!nextTurnId) {
      return { source, originTurnId: currentTurnId, foundInMessages: messageSource !== undefined };
    }
    currentTurnId = nextTurnId;
  }
  return undefined;
}

export async function isUserStartedTaskTurn(
  ports: UserTurnInitiatorPorts,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  if (!ports.messages?.resolveTurnSource && !ports.inspection?.turnIngressSource) return false;
  const source = (await resolveEffectiveUserTurnOrigin(ports, sessionId, turnId))?.source;
  return source?.source !== undefined && USER_TYPED_SOURCES.has(source.source);
}
