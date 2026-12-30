import { randomUUID } from 'node:crypto';

import {
  ConversationTurnRejectedError,
  type ConversationIngress,
  type ConversationMessageInput,
  type RuntimeConversation,
} from '@mavis/conversation-contract';
import type {
  SendRemoteMessageReq,
  SendRemoteMessageResp,
} from '@mavis/protocol/local';

import { logger } from '@mavis/shared/local-runtime-logging/logger';

import { mapTurnRejection } from '../../service/session-system/index.js';
import { ApplicationError } from './errors.js';
import type { ApplicationMetricsClient } from '../session/metrics.js';

/** Deliveries a sender retry with the same idempotency key collapses into. */
const RECEIPT_CAPACITY = 1000;
const RECEIPT_TTL_MS = 30 * 60 * 1000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

type RemoteMessageMode = 'started' | 'queued' | 'activated' | 'steered' | 'duplicate';

export interface RemoteMessageDeliveryOptions {
  readonly sessions: Pick<RuntimeConversation['query'], 'getSession'>;
  readonly ingress: Pick<ConversationIngress, 'submit' | 'steer'>;
  /** Desktop composer send preference; `delivery: auto` follows it, like a local session send. */
  readonly composerSendBehavior?: () => Promise<'queue' | 'steer'>;
  /** Counter sink for `remote_message_received_total`. Absent → noop. */
  readonly metrics?: ApplicationMetricsClient;
  readonly nowMs?: () => number;
}

interface Admission {
  readonly route: 'steer' | 'submit';
  readonly mode: RemoteMessageMode;
  readonly turnId: string;
  readonly queueItemId?: string;
}

interface Receipt {
  readonly expiresAt: number;
  readonly admission: Promise<{ turnId: string; queueItemId?: string }>;
}

/**
 * Admits a message from a session on another device (SSH or Remote Control)
 * into a session on this runtime. It takes the same ingress entry points as a
 * local `session send` with source `communication`, so the message lands the
 * same way and the model sees the peer envelope, marked remote. The call only
 * reports how the message was admitted; the sender reads the reply back.
 */
export class RemoteMessageDelivery {
  private readonly receipts = new Map<string, Receipt>();

  constructor(private readonly options: RemoteMessageDeliveryOptions) {}

  async deliver(req: SendRemoteMessageReq): Promise<SendRemoteMessageResp> {
    const input = this.validated(req);
    const now = this.options.nowMs?.() ?? Date.now();
    const receiptKey = receiptKeyOf(input);
    const existing = receiptKey ? this.liveReceipt(receiptKey, now) : undefined;
    if (existing) return this.duplicate(input, existing);
    const admission = this.admit(input);
    if (receiptKey) this.remember(receiptKey, now, admission);
    try {
      const result = await admission;
      logger.info(
        { ...logFields(input), mode: result.mode, turnId: result.turnId, route: result.route },
        'Remote message admitted',
      );
      this.reportReceived('ok', result.mode);
      return admissionResponse(result.mode, result);
    } catch (error) {
      // A failed admission delivered nothing, so a retry must be able to try again.
      if (receiptKey) this.forget(receiptKey, admission);
      const mapped = toApplicationError(error);
      logger.warn(
        { ...logFields(input), code: mapped?.key ?? 'UNMAPPED' },
        'Remote message rejected',
      );
      this.reportReceived('error', 'none', mapped ?? error);
      throw mapped ?? error;
    }
  }

  /**
   * `remote_message_received_total`: one message another device sent to a
   * session on this runtime, counted once when it settled, admitted or not.
   * No `source` label: the request carries no channel, only the sender's own
   * self-description. Counts and enums only — never the sender, the target
   * session or the message content.
   */
  private reportReceived(
    status: 'ok' | 'error',
    mode: RemoteMessageMode | 'none',
    error?: unknown,
  ): void {
    try {
      this.options.metrics?.counter('remote_message_received_total', 1, {
        status,
        mode,
        error_code: status === 'ok' ? 'none' : receivedErrorLabel(error),
      });
    } catch {
      // A telemetry outage must not turn a delivery into a failure.
    }
  }

  /** A message this runtime refused to look at is still one it received. */
  private validated(req: SendRemoteMessageReq): ValidatedRemoteMessage {
    try {
      return validate(req);
    } catch (error) {
      this.reportReceived('error', 'none', error);
      throw error;
    }
  }

  private async duplicate(
    input: ValidatedRemoteMessage,
    existing: Receipt,
  ): Promise<SendRemoteMessageResp> {
    let prior: Awaited<Receipt['admission']>;
    try {
      prior = await existing.admission;
    } catch (error) {
      // A retry that joined a failing first request reports the same code as that request.
      const mapped = toApplicationError(error);
      logger.warn(
        { ...logFields(input), code: mapped?.key ?? 'UNMAPPED', joined: true },
        'Remote message rejected',
      );
      this.reportReceived('error', 'none', mapped ?? error);
      throw mapped ?? error;
    }
    logger.info(
      { ...logFields(input), mode: 'duplicate', turnId: prior.turnId },
      'Remote message duplicate',
    );
    this.reportReceived('ok', 'duplicate');
    return admissionResponse('duplicate', prior);
  }

  private async admit(input: ValidatedRemoteMessage): Promise<Admission> {
    await this.assertDeliverable(input.sessionId);
    const message: ConversationMessageInput = {
      content: input.content,
      attachments: [],
      origin: remoteOrigin(input.sender),
    };
    const route = input.delivery === 'steer' ? 'steer' : await this.preferredRoute(input);
    return route === 'steer' ? this.steer(input, message) : this.submit(input, message);
  }

  private async assertDeliverable(sessionId: string): Promise<void> {
    const target = await this.options.sessions.getSession(sessionId);
    if (!target) {
      throw new ApplicationError(404, 'SESSION_NOT_FOUND', `Session not found: ${sessionId}`);
    }
    if (target.archived) {
      throw new ApplicationError(409, 'SESSION_ARCHIVED', `Session is archived: ${sessionId}`);
    }
  }

  private async steer(
    input: ValidatedRemoteMessage,
    message: ConversationMessageInput,
  ): Promise<Admission> {
    const steered = await this.options.ingress.steer({
      sessionId: input.sessionId,
      source: 'communication',
      // Same producer identity as a local session send: a machine producer, never user steering.
      producerId: `session-send:${input.sender.sessionId}`,
      idempotencyKey: `remote-message:${input.idempotencyKey ?? randomUUID()}`,
      message,
    });
    if (steered.mode === 'activated') observe(steered.completion);
    return { route: 'steer', mode: steered.mode, turnId: steered.turnId };
  }

  private async submit(
    input: ValidatedRemoteMessage,
    message: ConversationMessageInput,
  ): Promise<Admission> {
    const accepted = await this.options.ingress.submit({
      sessionId: input.sessionId,
      source: 'communication',
      allowQueue: true,
      message,
    });
    observe(accepted.completion);
    // Queue admission answers `queued` even when it already started this item's own Turn.
    const started = accepted.mode === 'queued' && accepted.queue?.dispatched === true;
    return {
      route: 'submit',
      mode: started ? 'started' : accepted.mode,
      turnId: accepted.turnId,
      ...(accepted.queue && !started ? { queueItemId: accepted.queue.itemId } : {}),
    };
  }

  /** `auto` follows the desktop composer preference; a failed read falls back to queue. */
  private async preferredRoute(input: ValidatedRemoteMessage): Promise<'steer' | 'submit'> {
    if (!this.options.composerSendBehavior) return 'submit';
    try {
      return (await this.options.composerSendBehavior()) === 'steer' ? 'steer' : 'submit';
    } catch {
      logger.warn(logFields(input), 'Remote message could not read the composer send preference');
      return 'submit';
    }
  }

  private liveReceipt(key: string, now: number): Receipt | undefined {
    const receipt = this.receipts.get(key);
    if (!receipt) return undefined;
    if (receipt.expiresAt <= now) {
      this.receipts.delete(key);
      return undefined;
    }
    return receipt;
  }

  private remember(
    key: string,
    now: number,
    admission: Promise<{ turnId: string; queueItemId?: string }>,
  ): void {
    // A rejected admission is removed by `deliver`; this keeps it from surfacing as unhandled.
    observe(admission);
    this.receipts.set(key, { expiresAt: now + RECEIPT_TTL_MS, admission });
    while (this.receipts.size > RECEIPT_CAPACITY) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
    }
  }

  private forget(key: string, admission: Receipt['admission']): void {
    if (this.receipts.get(key)?.admission === admission) this.receipts.delete(key);
  }
}

interface ValidatedRemoteMessage {
  readonly sessionId: string;
  readonly content: string;
  readonly sender: {
    readonly sessionId: string;
    readonly deviceName?: string;
    readonly agentName?: string;
    readonly title?: string;
  };
  readonly delivery: 'auto' | 'steer';
  readonly idempotencyKey?: string;
}

function validate(req: SendRemoteMessageReq): ValidatedRemoteMessage {
  const sessionId = text(req.id);
  if (!sessionId) throw invalid('id is required');
  const content = typeof req.content === 'string' ? req.content.trim() : '';
  if (!content) throw invalid('content must be a non-empty string');
  const idempotencyKey = validateIdempotencyKey(req.idempotencyKey);
  return {
    sessionId,
    content,
    sender: validateSender(req.sender as Partial<SendRemoteMessageReq['sender']> | undefined),
    delivery: validateDelivery(req.delivery),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

function validateSender(
  sender: Partial<SendRemoteMessageReq['sender']> | undefined,
): ValidatedRemoteMessage['sender'] {
  const sessionId = text(sender?.sessionId);
  if (!sessionId) throw invalid('sender.session_id is required');
  const deviceName = text(sender?.deviceName);
  const agentName = text(sender?.agentName);
  const title = text(sender?.title);
  return {
    sessionId,
    ...(deviceName ? { deviceName } : {}),
    ...(agentName ? { agentName } : {}),
    ...(title ? { title } : {}),
  };
}

function validateDelivery(value: string | undefined): ValidatedRemoteMessage['delivery'] {
  if (value === undefined || value === '' || value === 'auto') return 'auto';
  if (value === 'steer') return 'steer';
  throw invalid('delivery must be auto or steer');
}

function validateIdempotencyKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const key = text(value);
  if (!key) throw invalid('idempotency_key must be a non-empty string');
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw invalid(`idempotency_key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
  }
  return key;
}

/** Session ids only; the message content is never logged. */
function logFields(input: ValidatedRemoteMessage): Record<string, string> {
  return { sessionId: input.sessionId, senderSessionId: input.sender.sessionId };
}

function receiptKeyOf(input: ValidatedRemoteMessage): string | undefined {
  return input.idempotencyKey ? `${input.sessionId}\u0000${input.idempotencyKey}` : undefined;
}

function remoteOrigin(
  sender: ValidatedRemoteMessage['sender'],
): NonNullable<ConversationMessageInput['origin']> {
  return {
    fromSession: sender.sessionId,
    command: 'session send',
    ...(sender.agentName ? { fromAgent: sender.agentName } : {}),
    ...(sender.title ? { fromTitle: sender.title } : {}),
    ...(sender.deviceName ? { fromDevice: sender.deviceName } : {}),
    remote: true,
  };
}

function admissionResponse(
  mode: RemoteMessageMode,
  admission: { readonly turnId: string; readonly queueItemId?: string },
): SendRemoteMessageResp {
  return {
    mode,
    turnId: admission.turnId,
    ...(admission.queueItemId ? { queueItemId: admission.queueItemId } : {}),
  };
}

/**
 * A rejection a sender can act on. Turn admission is classified exactly as a
 * local session send classifies it, so a remote sender reads one contract: a
 * busy reason stays SESSION_BUSY and every other refusal is SESSION_SEND_REJECTED
 * with the admission reason in its message, instead of all of them being busy.
 */
function toApplicationError(error: unknown): ApplicationError | undefined {
  if (error instanceof ApplicationError) return error;
  if (error instanceof ConversationTurnRejectedError) {
    const mapped = mapTurnRejection(error);
    return new ApplicationError(mapped.status, mapped.code, mapped.message);
  }
  return undefined;
}

/**
 * Every `ApplicationError` key a remote delivery can be refused with: the
 * request itself (`validate`), the target session (`assertDeliverable`) and Turn
 * admission (`mapTurnRejection`, the same classification a local session send
 * uses). Anything else — an unmapped throw from the ingress or the session
 * query — reports as `other` so the series stays bounded.
 */
const RECEIVED_ERROR_CODES: ReadonlySet<string> = new Set([
  'REMOTE_MESSAGE_INVALID',
  'SESSION_NOT_FOUND',
  'SESSION_ARCHIVED',
  'SESSION_BUSY',
  'SESSION_SEND_REJECTED',
  'SESSION_WORKTREE_CLEANED',
]);

function receivedErrorLabel(error: unknown): string {
  const key = error instanceof ApplicationError ? error.key : undefined;
  return key && RECEIVED_ERROR_CODES.has(key) ? key : 'other';
}

/** The receiver never waits on these; their settlement still has to be consumed. */
const remoteMessageObservations = new WeakSet<Promise<void>>();

function observe(settlement: Promise<unknown> | undefined): void {
  if (settlement) remoteMessageObservations.add(consumeSettlement(settlement));
}

async function consumeSettlement(settlement: Promise<unknown>): Promise<void> {
  try {
    await settlement;
  } catch {
    // The Turn reports its own outcome; the sender reads it back from the target session.
  }
}

function invalid(message: string): ApplicationError {
  return new ApplicationError(400, 'REMOTE_MESSAGE_INVALID', message);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
