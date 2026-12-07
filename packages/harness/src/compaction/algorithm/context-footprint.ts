/**
 * Where a footprint's `inputTokens` came from.
 *
 * `provider_anchor` means the number is built from a Provider usage measurement of the
 * request that produced the anchored response, plus a local estimate of only the messages
 * appended since. `local_estimate` means no Provider usage covers this history, so the whole
 * number came from the local estimator.
 *
 * The two are not interchangeable when reading a reported number: on image-heavy histories
 * an anchored value can sit far below the local estimate, so a consumer explaining "the panel
 * said 30% and then compaction fired" needs the source, not just the number.
 */
export type ContextFootprintSource = 'provider_anchor' | 'local_estimate';

export interface ContextFootprint {
  readonly inputTokens: number;
  readonly serializedBytes: number;
}

export interface PairedContextFootprint {
  readonly before: ContextFootprint;
  readonly after: ContextFootprint;
}

export interface CompactionLimits {
  readonly providerInputLimit: number;
  readonly maxSerializedInputBytes?: number;
}
