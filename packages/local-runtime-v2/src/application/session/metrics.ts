import type { AllowedMetricName } from '@mavis/shared/local-runtime-logging/metrics';

/** Low-cardinality Session metrics shared by Desktop-facing use cases. */
export interface ApplicationMetricsClient {
  counter(name: AllowedMetricName, value: number, tags?: Record<string, string>): void;
  histogram?(name: AllowedMetricName, value: number, tags?: Record<string, string>): void;
}

/** Metrics are diagnostic only and must never change the application result. */
export function countApplicationMetric(
  metrics: ApplicationMetricsClient | undefined,
  name: AllowedMetricName,
  tags: Record<string, string>,
): void {
  try {
    metrics?.counter(name, 1, tags);
  } catch {
    // A telemetry outage must not turn a successful Desktop operation into a failure.
  }
}

/** Best-effort histogram observation for Desktop-facing application operations. */
function observeApplicationMetric(
  metrics: ApplicationMetricsClient | undefined,
  name: AllowedMetricName,
  value: number,
  tags?: Record<string, string>,
): void {
  try {
    metrics?.histogram?.(name, value, tags);
  } catch {
    // A telemetry outage must not turn a successful Desktop operation into a failure.
  }
}

export interface InputSummaryTelemetrySample {
  readonly scannedRows: number;
  readonly dataJsonBytes: number;
}

/** Preserves the legacy `session_input_navigation_*` telemetry series on V2 summary reads. */
export async function trackInputSummaryRead<TPage>(
  metrics: ApplicationMetricsClient | undefined,
  nowMs: (() => number) | undefined,
  read: (onTelemetry: (sample: InputSummaryTelemetrySample) => void) => Promise<TPage>,
): Promise<TPage> {
  const clock = nowMs ?? Date.now;
  const startedAt = clock();
  let status: 'ok' | 'error' = 'error';
  let telemetry: InputSummaryTelemetrySample | undefined;
  try {
    const page = await read((sample) => {
      telemetry = sample;
    });
    countApplicationMetric(metrics, 'session_input_navigation_request_total', { status: 'ok' });
    if (telemetry !== undefined) {
      observeApplicationMetric(
        metrics,
        'session_input_navigation_scanned_rows',
        telemetry.scannedRows,
      );
      observeApplicationMetric(
        metrics,
        'session_input_navigation_data_json_bytes',
        telemetry.dataJsonBytes,
      );
    }
    status = 'ok';
    return page;
  } catch (error) {
    countApplicationMetric(metrics, 'session_input_navigation_request_total', { status: 'error' });
    throw error;
  } finally {
    observeApplicationMetric(metrics, 'session_input_navigation_duration_ms', clock() - startedAt, {
      status,
    });
  }
}
