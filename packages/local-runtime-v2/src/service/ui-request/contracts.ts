import type { CanvasFailureDetails } from '@mavis/shared/canvas-agent';
import type { DesktopToolErrorCode } from '@mavis/agent-tools';
import type {
  GlobalEventPublisher,
  GlobalUiRequestOperation,
  GlobalUiRequestTarget,
} from '@mavis/shared/global-events';

/**
 * What the UI posts back for one `ui.request`. `ok: false` carries a stable
 * code from `DESKTOP_TOOL_ERROR_CODES` so the metric label stays bounded.
 */
export type UiRequestReply =
  | { readonly ok: true; readonly data?: Readonly<Record<string, unknown>> }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message?: string;
      readonly canvasError?: CanvasFailureDetails;
    };

/**
 * What the broker reports back to the calling tool. A failure carries the code
 * the UI reported when it is one of `DESKTOP_TOOL_ERROR_CODES`, so the tool
 * result and the metric label agree on what went wrong.
 */
export type UiRequestOutcome =
  | { readonly ok: true; readonly data: Readonly<Record<string, unknown>> }
  | {
      readonly ok: false;
      readonly code: DesktopToolErrorCode;
      readonly message: string;
      readonly canvasError?: CanvasFailureDetails;
    };

/** One request: which conversation asked, and the closed per-operation target. */
type UiRequestInput = { readonly sessionId: string } & GlobalUiRequestTarget;

/** How the broker accepted a reply; the route maps it to a status code. */
type UiRequestReplyAcceptance = 'accepted' | 'unknown' | 'already-settled';

export interface UiRequestMetrics {
  counter(name: string, value: number, labels?: Record<string, string>): void;
  histogram(name: string, value: number, labels?: Record<string, string>): void;
}

interface UiRequestLogger {
  error(fields: Record<string, unknown>, message: string): void;
}

export interface UiRequestBrokerOptions {
  readonly publishGlobalEvent: GlobalEventPublisher;
  readonly metrics?: UiRequestMetrics;
  readonly logger?: UiRequestLogger;
  readonly nowMs?: () => number;
  readonly newRequestId?: () => string;
  /** Overrides the per-operation deadline; tests use it to stay fast. */
  readonly timeoutMsFor?: (
    operation: GlobalUiRequestOperation,
    target?: GlobalUiRequestTarget['target'],
  ) => number;
}

/** The surface the Agent tools and the reply route use. */
export interface UiRequestBroker {
  /**
   * The host owns the MetricsClient, and the Runtime composes the broker, so
   * the host attaches its sink here once it is bound.
   */
  attachMetrics(metrics: UiRequestMetrics): void;
  request(input: UiRequestInput, signal?: AbortSignal): Promise<UiRequestOutcome>;
  reply(requestId: string, reply: UiRequestReply): UiRequestReplyAcceptance;
  /** Pending requests, for shutdown and tests. */
  pendingCount(): number;
}
