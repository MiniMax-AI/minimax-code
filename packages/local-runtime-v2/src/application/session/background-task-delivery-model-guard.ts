import { isUnrecoverableMemoryModelConfigError } from '../../service/memory-system/index.js';
import { BYOK_MODEL_UNAVAILABLE_CODE } from '../../service/model-system/index.js';

/**
 * Codes of a refusal that happened before any upstream request, so the same Turn would be refused
 * again: `ModelRouteAvailabilityError` from the Turn gate, and the resolver's own refusal of a
 * BYOK / model-access model the persisted configuration no longer offers.
 */
const DETERMINISTIC_MODEL_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'MODEL_NOT_AVAILABLE_FOR_ROUTE',
  'DEFAULT_MODEL_NOT_AVAILABLE_FOR_ROUTE',
  BYOK_MODEL_UNAVAILABLE_CODE,
]);

/**
 * The gate's own wording, for a refusal that survived only as text: the production
 * `toTurnResult` seam settles a failed Turn as `{ status: 'failed', error: string, errorCode? }`,
 * and a settlement that lost its code leaves nothing but this message.
 *
 * The model id is matched as `".+"` rather than a quote-free run: a hand-typed id may itself
 * contain a quote, and the fixed `is not available for the "<route>" route` tail that follows
 * keeps the pattern anchored, so no unrelated message can match.
 */
const MODEL_ROUTE_UNAVAILABLE_MESSAGE =
  /^Model\s+".+"\s+is not available for the\s+"(?:managed_token_plan|minimax_api_key|custom_provider|configured_provider)"\s+route\b/u;

/**
 * Every error node a delivery Turn failure can hide behind: the error itself, its `cause` chain
 * and the members of an `AggregateError`. A flattened `ConversationTurnResult` carries the
 * refusal as a bare string, at the root or inside such a chain, so string nodes count too.
 * Bounded by identity so a cycle cannot loop.
 */
function collectErrorNodes(error: unknown): unknown[] {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || current === null) continue;
    if (typeof current !== 'object' && typeof current !== 'string') continue;
    if (seen.has(current)) continue;
    seen.add(current);
    nodes.push(current);
    // A string node is the whole message; there is nothing to walk into.
    if (typeof current === 'string') continue;
    queue.push(Reflect.get(current, 'cause'));
    const members = Reflect.get(current, 'errors');
    if (Array.isArray(members)) queue.push(...members);
  }
  return nodes;
}

function isModelRouteUnavailable(node: unknown): boolean {
  if (typeof node === 'string') return MODEL_ROUTE_UNAVAILABLE_MESSAGE.test(node);
  const name = Reflect.get(node as object, 'name');
  if (name === 'ModelRouteAvailabilityError') return true;
  // The code is checked before any message: it survives the flattening seam unchanged, while the
  // message of a refusal for an unusual model id may not match a pattern at all.
  const code = Reflect.get(node as object, 'code');
  if (typeof code === 'string' && DETERMINISTIC_MODEL_UNAVAILABLE_CODES.has(code)) return true;
  const message = Reflect.get(node as object, 'message');
  return typeof message === 'string' && MODEL_ROUTE_UNAVAILABLE_MESSAGE.test(message);
}

/**
 * Whether a failed delivery Turn was refused by a deterministic local model configuration or
 * route check: the model was switched off, removed, unbound, or is not available for the route.
 *
 * Such a Turn never reached an upstream request, so repeating it only repeats the same error.
 * Transient failures (network drops, upstream 4xx/5xx, store locks) are not matched here: the
 * anchored resolver patterns and the HTTP-status exclusion of the memory model guard decide.
 */
export function isDeterministicModelUnavailableError(error: unknown): boolean {
  return collectErrorNodes(error).some(
    (node) => isModelRouteUnavailable(node) || isUnrecoverableMemoryModelConfigError(node),
  );
}
