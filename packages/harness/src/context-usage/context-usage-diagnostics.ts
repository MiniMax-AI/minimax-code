/**
 * Diagnostic sink for the Context Usage token counter.
 *
 * The counter is auxiliary and best-effort: it must never reach into a Host
 * runtime package just to log, and a throwing sink must never affect the owning
 * Turn. Hosts install their own sink once at composition time; without one the
 * counter stays silent.
 */
export interface ContextUsageDiagnosticsLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

const SILENT_LOGGER: ContextUsageDiagnosticsLogger = {
  info: () => undefined,
  warn: () => undefined,
};

let sink: ContextUsageDiagnosticsLogger = SILENT_LOGGER;

/** Installs the Host diagnostic sink; an absent logger restores the silent default. */
export function configureContextUsageDiagnosticsLogger(
  logger: ContextUsageDiagnosticsLogger | undefined,
): void {
  sink = logger ?? SILENT_LOGGER;
}

/** Every Context Usage diagnostic goes through here; a failing sink is swallowed. */
export const contextUsageDiagnostics: ContextUsageDiagnosticsLogger = {
  info: (fields, message) => {
    try {
      sink.info(fields, message);
    } catch {
      // Diagnostics must never affect the owning Turn.
    }
  },
  warn: (fields, message) => {
    try {
      sink.warn(fields, message);
    } catch {
      // Diagnostics must never affect the owning Turn.
    }
  },
};
