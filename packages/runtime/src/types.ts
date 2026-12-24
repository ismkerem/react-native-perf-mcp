export const DEFAULT_COLLECTOR_PORT = 43127;

export type RenderPhase = "mount" | "update" | "nested-update";

export interface RenderEvent {
  type: "render";
  timestamp: number;
  componentName: string;
  phase: RenderPhase;
  actualDurationMs: number;
  baseDurationMs?: number;
  changedProps?: string[];
  memoized?: boolean;
  interactionName?: string;
}

export interface JsStallEvent {
  type: "js_stall";
  timestamp: number;
  durationMs: number;
  screenName?: string;
  interactionName?: string;
}

export interface PerfMarkEvent {
  type: "perf_mark";
  timestamp: number;
  name: string;
  durationMs: number;
  interactionName?: string;
}

export interface JsMonitorTick {
  type: "js_monitor_tick";
  timestamp: number;
  thresholdMs: number;
  interactionName?: string;
}

export type TelemetryEvent = RenderEvent | JsStallEvent | PerfMarkEvent | JsMonitorTick;

export interface TelemetryBatch {
  sessionId: string;
  appName?: string;
  events: TelemetryEvent[];
}
