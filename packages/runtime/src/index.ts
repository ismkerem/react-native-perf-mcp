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
  PerfProfiler,
  getChangedPropNames,
  usePropDiffTracker,
  type PerfProfilerProps,
} from "./profiler.js";
