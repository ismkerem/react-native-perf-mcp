import type {
  GfxInfoMetrics,
  MemInfoMetrics,
} from "../android/types.js";
import type { TelemetrySummary } from "../telemetry/store.js";

export type BottleneckClassification =
  | "healthy"
  | "js-bound"
  | "ui-or-gpu-bound"
  | "mixed";

export interface CorrelationReport {
  classification: BottleneckClassification;
  jsPressure: "low" | "high";
  nativePressure: "low" | "high";
  signals: {
    worstAvgUpdateMs: number;
    maxJsStallMs: number;
    brokenMemoCount: number;
    jankPercent: number;
    p95FrameMs: number | null;
    slowUiThread: number;
    totalPssMb: number | null;
  };
  recommendations: string[];
}

export function correlateJsAndAndroid(
  jsSummary: TelemetrySummary,
  gfx: GfxInfoMetrics,
  memory: MemInfoMetrics,
): CorrelationReport {
  const updateAvgs = jsSummary.components
    .map((c) => c.avgUpdateDurationMs)
    .filter((v): v is number => v !== null);
  const worstAvgUpdateMs =
    updateAvgs.length > 0 ? Math.max(...updateAvgs) : 0;

  const jsHigh =
    worstAvgUpdateMs > 16.6 ||
    jsSummary.maxStallMs > 50 ||
    jsSummary.totalBrokenMemoCount > 0;
  const nativeHigh =
    gfx.jankPercent > 5 ||
    (gfx.p95Ms !== null && gfx.p95Ms > 16.6) ||
    gfx.slowUiThread > 0;

  let classification: BottleneckClassification = "healthy";
  if (jsHigh && nativeHigh) classification = "mixed";
  else if (jsHigh) classification = "js-bound";
  else if (nativeHigh) classification = "ui-or-gpu-bound";

  const recommendations: string[] = [];
  if (classification === "js-bound") {
    recommendations.push(
      "JS telemetry exceeds frame/stall thresholds while Android frames look smooth. Focus on JS re-renders, broken memoization, or synchronous JS work (and confirm on a Release build).",
    );
  } else if (classification === "ui-or-gpu-bound") {
    recommendations.push(
      "Android frame jank is elevated while JS thread looks healthy. Inspect deep view hierarchies, shadows, large images, overdraw, or non-native-driver animations.",
    );
  } else if (classification === "mixed") {
    recommendations.push(
      "Both JS and Android UI/GPU metrics are degraded. Fix JS stalls and excessive list updates first, then re-measure Android gfxinfo.",
    );
  } else {
    recommendations.push(
      "Both JS and Android metrics are within healthy thresholds for this sample.",
    );
  }

  if (memory.totalPssMb !== null && memory.totalPssMb > 400) {
    recommendations.push(
      `Total PSS memory is ${memory.totalPssMb} MB (> 400 MB). Run check_memory_leak across screen open/close cycles.`,
    );
  }

  return {
    classification,
    jsPressure: jsHigh ? "high" : "low",
    nativePressure: nativeHigh ? "high" : "low",
    signals: {
      worstAvgUpdateMs,
      maxJsStallMs: jsSummary.maxStallMs,
      brokenMemoCount: jsSummary.totalBrokenMemoCount ?? 0,
      jankPercent: gfx.jankPercent,
      p95FrameMs: gfx.p95Ms,
      slowUiThread: gfx.slowUiThread,
      totalPssMb: memory.totalPssMb,
    },
    recommendations,
  };
}
