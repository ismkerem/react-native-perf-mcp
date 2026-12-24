import { z } from "zod";

export const DEFAULT_COLLECTOR_PORT = 43127;

export const RenderPhaseSchema = z.enum(["mount", "update", "nested-update"]);

export const RenderEventSchema = z.object({
  type: z.literal("render"),
  timestamp: z.number(),
  componentName: z.string().min(1),
  phase: RenderPhaseSchema,
  actualDurationMs: z.number().nonnegative(),
  baseDurationMs: z.number().nonnegative().optional(),
  changedProps: z.array(z.string()).optional(),
  memoized: z.boolean().optional(),
  interactionName: z.string().min(1).optional(),
});

export const JsStallEventSchema = z.object({
  type: z.literal("js_stall"),
  timestamp: z.number(),
  durationMs: z.number().positive(),
  screenName: z.string().optional(),
  interactionName: z.string().min(1).optional(),
});

export const JsMonitorTickSchema = z.object({
  type: z.literal("js_monitor_tick"),
  timestamp: z.number(),
  thresholdMs: z.number().positive(),
  interactionName: z.string().min(1).optional(),
});
export type JsMonitorTick = z.infer<typeof JsMonitorTickSchema>;

export const PerfMarkEventSchema = z.object({
  type: z.literal("perf_mark"),
  timestamp: z.number(),
  name: z.string().min(1),
  durationMs: z.number().nonnegative(),
  interactionName: z.string().min(1).optional(),
});

export const PerfBudgetSchema = z.object({
  maxAvgRenderMs: z.number().positive().optional(),
  maxStallMs: z.number().positive().optional(),
  maxRenderRegressionPercent: z.number().nonnegative().optional(),
  maxDurationRegressionPercent: z.number().nonnegative().optional(),
  maxTotalRenders: z.number().int().positive().optional(),
});

export const TelemetryEventSchema = z.discriminatedUnion("type", [
  RenderEventSchema,
  JsStallEventSchema,
  JsMonitorTickSchema,
  PerfMarkEventSchema,
]);

export const TelemetryBatchSchema = z.object({
  sessionId: z.string().min(1),
  appName: z.string().optional(),
  events: z.array(TelemetryEventSchema).min(1).max(500),
});

export type RenderPhase = z.infer<typeof RenderPhaseSchema>;
export type RenderEvent = z.infer<typeof RenderEventSchema>;
export type JsStallEvent = z.infer<typeof JsStallEventSchema>;
export type PerfMarkEvent = z.infer<typeof PerfMarkEventSchema>;
export type PerfBudget = z.infer<typeof PerfBudgetSchema>;
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;
export type TelemetryBatch = z.infer<typeof TelemetryBatchSchema>;
