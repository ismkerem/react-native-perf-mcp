import { getPerfClient, type TelemetryClient } from "./client.js";

export interface JsStallMonitorOptions {
  intervalMs?: number;
  thresholdMs?: number;
  screenName?: string;
  client?: TelemetryClient;
}

export function startJsStallMonitor(
  options: JsStallMonitorOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 100;
  const thresholdMs = options.thresholdMs ?? 50;
  const client = options.client ?? getPerfClient();

  if (!client || !client.isEnabled) {
    return () => {};
  }

  let expectedTick = Date.now() + intervalMs;

  const timer = setInterval(() => {
    const now = Date.now();
    const lagMs = now - expectedTick;
    expectedTick = now + intervalMs;

    if (lagMs >= thresholdMs) {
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
