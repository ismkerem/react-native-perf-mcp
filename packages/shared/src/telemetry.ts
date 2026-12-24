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
});

export const JsStallEventSchema = z.object({
  type: z.literal("js_stall"),
  timestamp: z.number(),
  durationMs: z.number().positive(),
  screenName: z.string().optional(),
});

export const TelemetryEventSchema = z.discriminatedUnion("type", [
  RenderEventSchema,
  JsStallEventSchema,
]);

export const TelemetryBatchSchema = z.object({
  sessionId: z.string().min(1),
  appName: z.string().optional(),
  events: z.array(TelemetryEventSchema).min(1).max(500),
});

export type RenderPhase = z.infer<typeof RenderPhaseSchema>;
export type RenderEvent = z.infer<typeof RenderEventSchema>;
export type JsStallEvent = z.infer<typeof JsStallEventSchema>;
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;
export type TelemetryBatch = z.infer<typeof TelemetryBatchSchema>;
