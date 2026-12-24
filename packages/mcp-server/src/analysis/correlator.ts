import type {
  GfxInfoMetrics,
  MemInfoMetrics,
} from "../android/types.js";
import type { TelemetrySummary } from "../telemetry/store.js";

export type BottleneckClassification =
  | "insufficient-data"
  | "healthy"
  | "js-bound"
  | "ui-or-gpu-bound"
  | "mixed";

export interface CorrelationReport {
  classification: BottleneckClassification;
  jsPressure: "low" | "high" | "unknown";
  nativePressure: "low" | "high" | "unknown";
  signals: {
    worstAvgUpdateMs: number | null;
    maxJsStallMs: number | null;
    brokenMemoCount: number;
    jankPercent: number | null;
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
  expectedAppName?: string,
): CorrelationReport {
  const updateAvgs = jsSummary.components
    .map((c) => c.avgUpdateDurationMs)
    .filter((v): v is number => v !== null);
  const worstAvgUpdateMs =
    updateAvgs.length > 0 ? Math.max(...updateAvgs) : null;

  const jsHigh =
    (worstAvgUpdateMs !== null && worstAvgUpdateMs > 16.6) ||
    jsSummary.maxStallMs > 50 ||
    jsSummary.totalBrokenMemoCount > 0;
  const nativeHigh =
    (gfx.jankPercent !== null && gfx.jankPercent > 5) ||
    (gfx.p95Ms !== null && gfx.p95Ms > 16.6) ||
    gfx.slowUiThread > 0;

  const mixedSessions = (jsSummary.sources?.length ?? 0) > 1;
  const appMatches = !expectedAppName || jsSummary.sources?.[0]?.appName === expectedAppName;
  const stallMonitorObserved =
    jsSummary.stallDetectionThresholdMs !== undefined &&
    jsSummary.stallDetectionThresholdMs <= 50;
  const hasJs =
    appMatches && !mixedSessions &&
    (jsHigh || (worstAvgUpdateMs !== null && stallMonitorObserved));
  const hasNative =
    gfx.processFound &&
    gfx.totalFrames > 0 &&
    gfx.jankPercent !== null &&
    gfx.p95Ms !== null;
  let classification: BottleneckClassification = "healthy";
  if (!hasJs || !hasNative) classification = "insufficient-data";
  else if (jsHigh && nativeHigh) classification = "mixed";
  else if (jsHigh) classification = "js-bound";
  else if (nativeHigh) classification = "ui-or-gpu-bound";

  const recommendations: string[] = [];
  if (classification === "insufficient-data") {
    if (!appMatches) recommendations.push("Set the runtime appName to the Android package name or use profile_scroll.");
    if (mixedSessions)
      recommendations.push(
        "Clear telemetry or use profile_scroll to isolate one app and device.",
      );
    if (!hasJs)
      recommendations.push(
        "Capture React updates and run the JS stall monitor during the interaction.",
      );
    if (!hasNative)
      recommendations.push(
        "Capture Android frames with reported jank and frame times.",
      );
  } else if (classification === "js-bound") {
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
    jsPressure: !hasJs ? "unknown" : jsHigh ? "high" : "low",
    nativePressure: !hasNative ? "unknown" : nativeHigh ? "high" : "low",
    signals: {
      worstAvgUpdateMs,
      maxJsStallMs: stallMonitorObserved || jsSummary.totalStallEvents > 0 ? jsSummary.maxStallMs : null,
      brokenMemoCount: jsSummary.totalBrokenMemoCount ?? 0,
      jankPercent: gfx.jankPercent,
      p95FrameMs: gfx.p95Ms,
      slowUiThread: gfx.slowUiThread,
      totalPssMb: memory.totalPssMb,
    },
    recommendations,
  };
}
