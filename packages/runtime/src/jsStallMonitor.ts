import { getPerfClient, type TelemetryClient } from "./client.js";

const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_THRESHOLD_MS = 50;
const DEFAULT_MAX_STALL_GAP_MS = 5000;

export interface JsStallMonitorOptions {
  intervalMs?: number;
  thresholdMs?: number;
  maxStallGapMs?: number;
  screenName?: string;
  isPaused?: () => boolean;
  client?: TelemetryClient;
}

export function startJsStallMonitor(
  options: JsStallMonitorOptions = {},
): () => void {
  const intervalMs = Math.max(10, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const thresholdMs = Math.max(1, options.thresholdMs ?? DEFAULT_THRESHOLD_MS);
  const maxStallGapMs = Math.max(
    thresholdMs,
    options.maxStallGapMs ?? DEFAULT_MAX_STALL_GAP_MS,
  );
  const client = options.client ?? getPerfClient();

  if (!client || !client.isEnabled) {
    return () => {};
  }

  let expectedTick = Date.now() + intervalMs;

  const timer = setInterval(() => {
    const now = Date.now();
    if (options.isPaused?.()) {
      expectedTick = now + intervalMs;
      return;
    }

    const lagMs = now - expectedTick;
    expectedTick = now + intervalMs;

    if (lagMs >= thresholdMs && lagMs <= maxStallGapMs) {
      client.record({
        type: "js_stall",
        timestamp: now,
        durationMs: lagMs,
        ...(options.screenName ? { screenName: options.screenName } : {}),
      });
    }
  }, intervalMs);

  return () => {
    clearInterval(timer);
  };
}
