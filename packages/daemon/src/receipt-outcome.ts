export interface ReceiptOutcome {
  state: "completed" | "failed" | "cancelled" | "unknown";
  errorKind?: string;
  error?: string;
  durationMs?: number;
  cachedResult?: unknown;
}

export type DispatchPhase = "accepted" | "dispatched";
export const maxResultBytes = 512 * 1024;

/** Freeze the result at the time the driver returned, including its original completion time. */
export function prepareOutcome(outcome: ReceiptOutcome) {
  let resultJson: string | null = null;
  if (outcome.cachedResult !== undefined) {
    try {
      const json = JSON.stringify(outcome.cachedResult);
      if (typeof json === "string" && Buffer.byteLength(json) <= maxResultBytes) resultJson = json;
    } catch { /* The terminal state can still be recorded without a replayable payload. */ }
  }
  return { state: outcome.state, errorKind: outcome.errorKind ?? null, error: outcome.error?.slice(0, 4096) || null,
    durationMs: typeof outcome.durationMs === "number" && Number.isFinite(outcome.durationMs) ? Math.round(outcome.durationMs) : null,
    finishedAt: new Date().toISOString(), resultJson };
}
export type PreparedOutcome = ReturnType<typeof prepareOutcome>;
