import { CronDeliveryDeferredError } from './errors.js';
import { decodeCronModel } from '@mavis/shared/cron-model';
import type {
  CronDeliveryRequest,
  CronDeliveryResult,
  CronReplyChannel,
  CronTurnDeliveryPort,
} from './contracts.js';
import type { SteerSessionResult, TurnService } from '../turn-system/index.js';

type ReportDeliveryFailure = (sessionId: string, message: string) => void;

function createRuntimeCronTurnDelivery(
  turns: Pick<TurnService, 'steer'>,
  reportFailure: ReportDeliveryFailure | undefined,
): CronTurnDeliveryPort {
  return {
    deliver: (request) => deliverRuntimeCron(turns, request, reportFailure),
  };
}

function createOptionalRuntimeCronTurnDelivery(
  cronEnabled: boolean,
  override: CronTurnDeliveryPort | undefined,
  turns: Pick<TurnService, 'steer'>,
  reportFailure: ReportDeliveryFailure | undefined,
): CronTurnDeliveryPort | undefined {
  return cronEnabled
    ? (override ?? createRuntimeCronTurnDelivery(turns, reportFailure))
    : undefined;
}

/** Binds Cron Agent cleanup and returns the Session-side Cron delivery port, if Cron is owned. */
export function composeRuntimeCronDelivery<TCron>(
  owners: {
    readonly cron: { readonly service: TCron } | undefined;
    readonly turnSystem: { readonly turns: Pick<TurnService, 'steer'> };
  },
  options: {
    readonly compatibility: { readonly cron: { bindAgentCleanup(service: TCron): void } };
    readonly overrides?: { readonly cron?: { readonly turnDelivery?: CronTurnDeliveryPort } };
  },
  product: { readonly executor: { readonly reportFailure?: ReportDeliveryFailure } },
): CronTurnDeliveryPort | undefined {
  const { cron } = owners;
  if (cron) options.compatibility.cron.bindAgentCleanup(cron.service);
  return createOptionalRuntimeCronTurnDelivery(
    Boolean(cron),
    options.overrides?.cron?.turnDelivery,
    owners.turnSystem.turns,
    product.executor.reportFailure,
  );
}

export async function deliverRuntimeCron(
  turns: Pick<TurnService, 'steer'>,
  request: Pick<
    CronDeliveryRequest,
    'cronId' | 'runId' | 'sessionId' | 'text' | 'model' | 'beforeDelivery'
  > & {
    /**
     * Bunny's main session: a run that would join its active Turn is deferred
     * and delivered as a Turn of its own after that Turn ends (spec 4.3).
     */
    readonly deferWhileBusy?: boolean;
    /** The IM chat this schedule was created from: the run's final reply is sent there too. */
    readonly replyChannel?: CronReplyChannel;
  },
  reportFailure: ReportDeliveryFailure | undefined,
): Promise<CronDeliveryResult> {
  let result: SteerSessionResult;
  try {
    result = await turns.steer({
      sessionId: request.sessionId,
      input: {
        text: request.text,
        ...(request.model ? { model: toModelSelection(request.model) } : {}),
      },
      producerId: `cron:${request.cronId}`,
      idempotencyKey: request.runId,
      // Every Cron run needs a durable receipt, including deliveries to an active Turn.
      preDelivery: {
        accept: async ({ mode }) => {
          if (request.deferWhileBusy === true && mode === 'steered') {
            throw new CronDeliveryDeferredError('CRON_DELIVERY_ACTIVE_TURN');
          }
          await request.beforeDelivery?.();
        },
      },
      provenance: {
        source: 'cron',
        routingFingerprint: `cron:${request.cronId}:${request.runId}`,
        sourceContext: {
          cronId: request.cronId,
          runId: request.runId,
          ...(request.replyChannel ? { replyChannel: request.replyChannel } : {}),
        },
      },
    });
  } catch (error) {
    if (error instanceof CronDeliveryDeferredError) {
      return {
        delivered: false,
        retryable: true,
        ...(IDLE_RECOVERABLE_ERROR_CODES.has(error.code) ? { awaitIdle: true as const } : {}),
        errorCode: error.code,
      };
    }
    throw error;
  }
  if (result.delivered) return { delivered: true };
  return rejectedDeliveryResult(result.reason, request.sessionId, reportFailure);
}

function rejectedDeliveryResult(
  reason: string,
  sessionId: string,
  reportFailure: ReportDeliveryFailure | undefined,
): CronDeliveryResult {
  const errorCode = deliveryErrorCode(reason);
  const retryable = TEMPORARY_REJECTIONS.has(reason);
  const awaitIdle = retryable && IDLE_RECOVERABLE_ERROR_CODES.has(errorCode);
  if (!retryable) reportFailure?.(sessionId, errorCode);
  return {
    delivered: false,
    errorCode,
    ...(retryable ? { retryable: true as const } : {}),
    ...(awaitIdle ? { awaitIdle: true as const } : {}),
    error: `Cron steer delivery was rejected: ${reason}`,
  };
}

/**
 * Rejections cleared by the target Session's next Turn end or compaction/reset settlement
 * (`main_turn_ended` / `context_settled`), rather than by timed backoff polling.
 */
const IDLE_RECOVERABLE_ERROR_CODES = new Set([
  'CRON_DELIVERY_ACTIVE_TURN',
  'CRON_DELIVERY_COMPACTION_ACTIVE',
  'CRON_DELIVERY_ACTIVE_MODEL_OVERRIDE_UNSUPPORTED',
]);

const TEMPORARY_REJECTIONS = new Set([
  'priority-blocked',
  'session-mutating',
  'active-turn',
  'compaction-active',
  'delivery-closed',
  'active-model-override-unsupported',
  'policy:runtime:auth-pending',
  'policy:runtime:draining',
]);

function deliveryErrorCode(reason: string): string {
  // Admission policy reasons are structured identifiers, not persistable error codes.
  // Keep known recovery causes stable; never encode arbitrary policy names as codes.
  if (reason === 'policy:runtime:auth-pending') return 'CRON_DELIVERY_AUTH_PENDING';
  if (reason === 'policy:runtime:draining') return 'CRON_DELIVERY_RUNTIME_DRAINING';
  if (reason.startsWith('policy:')) return 'CRON_DELIVERY_POLICY_REJECTED';
  return `CRON_DELIVERY_${reason.toUpperCase().replaceAll('-', '_')}`;
}

function toModelSelection(model: string): { providerId?: string; modelId: string } {
  const { modelKey } = decodeCronModel(model);
  const slash = modelKey.indexOf('/');
  return slash > 0
    ? { providerId: modelKey.slice(0, slash), modelId: modelKey.slice(slash + 1) }
    : { modelId: modelKey };
}
