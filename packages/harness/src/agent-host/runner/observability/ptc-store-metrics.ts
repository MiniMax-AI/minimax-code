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
type InputsSurface = RegisteredMetricLabels<'ptc_inputs_call_total'>['surface'];
type SlowNoticeSurface = RegisteredMetricLabels<'ptc_slow_notice_total'>['surface'];
/**
 * `rule` of `ptc_lint_reject_total`, read off the registry so it cannot drift
 * from the label enum; the caller's own `PtcLintRuleId` has to stay assignable
 * to it, which the compiler checks at the call site.
 */
export type PtcLintRuleLabel = RegisteredMetricLabels<'ptc_lint_reject_total'>['rule'];
/** `hint` of `ptc_syntax_error_total`, read off the registry the same way. */
export type PtcSyntaxHintLabel = RegisteredMetricLabels<'ptc_syntax_error_total'>['hint'];

/**
 * `ptc_inputs_call_total`: one count per `run_code` call that carried a
 * non-empty top-level `inputs` object, with how that call went. `modelLabels`
 * are the Turn's already resolved `provider` / `model`; the registry bounds
 * them on ingest, so they are optional keys and never empty values.
 */
export function reportPtcInputsMetric(
  metrics: StoreMetricsSink | undefined,
  status: 'ok' | 'error',
  surface: InputsSurface,
  modelLabels: Readonly<Record<string, string>> = {},
): void {
  incrementMetric(metrics, 'ptc_inputs_call_total', 1, {
    surface,
    status,
    ...(modelLabels.provider === undefined ? {} : { provider: modelLabels.provider }),
    ...(modelLabels.model === undefined ? {} : { model: modelLabels.model }),
  });
}

/**
 * `ptc_lint_reject_total`: one count per run_code call the read-only
 * pre-execution lint refused, with the rule that refused it. Only lint
 * refusals are reported here; the other admission refusals never reach it.
 */
export function reportPtcLintRejectMetric(
  metrics: StoreMetricsSink | undefined,
  rule: PtcLintRuleLabel,
  surface: SlowNoticeSurface,
  modelLabels: Readonly<Record<string, string>> = {},
): void {
  incrementMetric(metrics, 'ptc_lint_reject_total', 1, {
    surface,
    rule,
    ...(modelLabels.provider === undefined ? {} : { provider: modelLabels.provider }),
    ...(modelLabels.model === undefined ? {} : { model: modelLabels.model }),
  });
}

/**
 * `ptc_slow_notice_total`: one count per finished program whose outer result
 * carried the slow-program elapsed-time line.
 */
export function reportPtcSlowNoticeMetric(
  metrics: StoreMetricsSink | undefined,
  surface: SlowNoticeSurface,
  modelLabels: Readonly<Record<string, string>> = {},
): void {
  incrementMetric(metrics, 'ptc_slow_notice_total', 1, {
    surface,
    ...(modelLabels.provider === undefined ? {} : { provider: modelLabels.provider }),
    ...(modelLabels.model === undefined ? {} : { model: modelLabels.model }),
  });
}

/**
 * `ptc_syntax_error_total`: one count per program QuickJS could not compile,
 * with the directed hint its outer error carried. A SyntaxError the program
 * threw while it ran is never reported here.
 */
export function reportPtcSyntaxErrorMetric(
  metrics: StoreMetricsSink | undefined,
  hint: PtcSyntaxHintLabel,
  surface: SlowNoticeSurface,
  modelLabels: Readonly<Record<string, string>> = {},
): void {
  incrementMetric(metrics, 'ptc_syntax_error_total', 1, {
    surface,
    hint,
    ...(modelLabels.provider === undefined ? {} : { provider: modelLabels.provider }),
    ...(modelLabels.model === undefined ? {} : { model: modelLabels.model }),
  });
}

export function reportPtcStoreMetrics(
  metrics: StoreMetricsSink | undefined,
  counts: { readonly writes: number; readonly loads: number },
  surface: StoreSurface,
): void {
  if (counts.writes) incrementMetric(metrics, 'ptc_store_write_total', counts.writes, { surface });
  if (counts.loads) incrementMetric(metrics, 'ptc_store_load_total', counts.loads, { surface });
}
