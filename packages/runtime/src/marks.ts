import { getPerfClient, type TelemetryClient } from "./client.js";

const activeMarks = new Map<string, number>();

function nowMs(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

export function markPerfStart(name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  activeMarks.set(trimmed, nowMs());
}

export function markPerfEnd(
  name: string,
  client?: TelemetryClient,
): number | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const start = activeMarks.get(trimmed);
  if (start === undefined) return null;
  activeMarks.delete(trimmed);

  const durationMs = Math.max(0, Math.round((nowMs() - start) * 100) / 100);
  const activeClient = client ?? getPerfClient();
  if (activeClient && activeClient.isEnabled) {
    activeClient.record({
      type: "perf_mark",
      timestamp: Date.now(),
      name: trimmed,
      durationMs,
    });
  }
  return durationMs;
}

export function clearPerfMarks(): void {
  activeMarks.clear();
}
