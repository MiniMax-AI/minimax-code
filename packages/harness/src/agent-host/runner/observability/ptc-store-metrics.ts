import {
  incrementMetric,
  type RegisteredMetricLabels,
} from '@mavis/shared/local-runtime-logging/metric-registry';

/**
 * `ptc_store_write_total` and `ptc_store_load_total`: how much a finished
 * run_code program persisted to its Session store and how often it read a
 * value back.
 *
 * They are reported here rather than in runner/ptc, because the PTC runner's
 * dependencies are explicitly bounded
 * (`agent-host-ptc-worker-adapter-default-deny` in
 * dependency-cruiser.config.mjs): only the PTC runner may load QuickJS-WASM and
 * create a Node Worker, so it does not admit @mavis/shared and cannot reach the
 * metric registry itself. Every other `ptc_*` metric in runner/ptc predates the
 * registry and still goes through the legacy list.
 *
 * This module deliberately imports nothing from runner/ptc: the reverse import
 * would close a cycle. The two types below are therefore spelled out here.
 * `surface` is read off the registry, so it cannot drift from the label enum;
 * the caller's own `PtcSurface` has to stay assignable to it, which the
 * compiler checks at the call site.
 *
 * Reporting is observational only: `incrementMetric` is a no-op without a
 * client and contains a throwing one, so it never changes what the Turn does.
 */

/** The one MetricsClient method these counters use; the real client fits as is. */
interface StoreMetricsSink {
  counter(name: string, value: number, labels?: Record<string, string>): void;
}

type StoreSurface = RegisteredMetricLabels<'ptc_store_write_total'>['surface'];

export function reportPtcStoreMetrics(
  metrics: StoreMetricsSink | undefined,
  counts: { readonly writes: number; readonly loads: number },
  surface: StoreSurface,
): void {
  if (counts.writes) incrementMetric(metrics, 'ptc_store_write_total', counts.writes, { surface });
  if (counts.loads) incrementMetric(metrics, 'ptc_store_load_total', counts.loads, { surface });
}
