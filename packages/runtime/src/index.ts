export {
  DEFAULT_COLLECTOR_PORT,
  type JsStallEvent,
  type JsMonitorTick,
  type PerfMarkEvent,
  type RenderEvent,
  type RenderPhase,
  type TelemetryBatch,
  type TelemetryEvent,
} from "./types.js";

export {
  TelemetryClient,
  getPerfClient,
  initPerfCollector,
  isDevMode,
  recordTelemetryEvent,
  setActiveInteraction,
  type TelemetryClientOptions,
} from "./client.js";

export {
  startJsStallMonitor,
  type JsStallMonitorOptions,
} from "./jsStallMonitor.js";

export {
  clearPerfMarks,
  markPerfEnd,
  markPerfStart,
} from "./marks.js";

export {
  PerfProfiler,
  getChangedPropNames,
  usePropDiffTracker,
  type PerfProfilerProps,
} from "./profiler.js";
