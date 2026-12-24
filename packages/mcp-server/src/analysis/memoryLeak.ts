export interface MemorySample {
  label?: string;
  totalPssMb: number;
  javaHeapMb?: number | null;
  nativeHeapMb?: number | null;
  graphicsMb?: number | null;
}

export interface MemoryLeakReport {
  verdict: "LIKELY_LEAK" | "MONITOR" | "STABLE";
  sampleCount: number;
  netGrowthMb: number;
  growthPercent: number | null;
  slopeMbPerCycle: number;
  javaGrowthMb: number | null;
  nativeGrowthMb: number | null;
  graphicsGrowthMb: number | null;
  monotonicIncreases: number;
  recommendations: string[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function linearSlope(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const y = values[i] ?? 0;
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return round2((n * sumXY - sumX * sumY) / denom);
}

function metricDelta(
  samples: MemorySample[],
  key: "javaHeapMb" | "nativeHeapMb" | "graphicsMb",
): number | null {
  const first = samples[0]?.[key];
  const last = samples[samples.length - 1]?.[key];
  if (
    first === null ||
    first === undefined ||
    last === null ||
    last === undefined
  ) {
    return null;
  }
  return round2(last - first);
}

export function analyzeMemoryTrend(samples: MemorySample[]): MemoryLeakReport {
  if (samples.length < 3) {
    throw new Error(
      "At least 3 memory samples are required to analyze a leak trend.",
    );
  }

  const pss = samples.map((s) => s.totalPssMb);
  const first = pss[0] ?? 0;
  const last = pss[pss.length - 1] ?? 0;
  const netGrowthMb = round2(last - first);
  const growthPercent =
    first > 0 ? round2(((last - first) / first) * 100) : null;
  const slopeMbPerCycle = linearSlope(pss);

  let monotonicIncreases = 0;
  for (let i = 1; i < pss.length; i++) {
    if ((pss[i] ?? 0) > (pss[i - 1] ?? 0)) {
      monotonicIncreases += 1;
    }
  }

  const javaGrowthMb = metricDelta(samples, "javaHeapMb");
  const nativeGrowthMb = metricDelta(samples, "nativeHeapMb");
  const graphicsGrowthMb = metricDelta(samples, "graphicsMb");

  let verdict: MemoryLeakReport["verdict"] = "STABLE";
  if (
    slopeMbPerCycle >= 2 &&
    netGrowthMb >= 10 &&
    monotonicIncreases >= Math.ceil((samples.length - 1) * 0.6)
  ) {
    verdict = "LIKELY_LEAK";
  } else if (slopeMbPerCycle >= 0.8 && netGrowthMb >= 5) {
    verdict = "MONITOR";
  }

  const recommendations: string[] = [];
  if (verdict === "LIKELY_LEAK") {
    recommendations.push(
      `Total PSS grew by +${netGrowthMb} MB (${slopeMbPerCycle} MB/cycle) across ${samples.length} cycles. Check uncleaned listeners, timers, subscriptions, and retained screen refs.`,
    );
  } else if (verdict === "MONITOR") {
    recommendations.push(
      `Moderate upward trend (+${netGrowthMb} MB). Run more open/close cycles or trigger GC before sampling to confirm.`,
    );
  } else {
    recommendations.push(
      "Memory usage looks stable across the provided samples.",
    );
  }

  if (graphicsGrowthMb !== null && graphicsGrowthMb >= 8) {
    recommendations.push(
      `Graphics memory grew by +${graphicsGrowthMb} MB. Inspect large cached images, bitmaps, or unmounted canvas/WebView instances.`,
    );
  }
  if (nativeGrowthMb !== null && nativeGrowthMb >= 8) {
    recommendations.push(
      `Native heap grew by +${nativeGrowthMb} MB. Inspect native modules, video/camera controllers, or JSI host objects.`,
    );
  }

  return {
    verdict,
    sampleCount: samples.length,
    netGrowthMb,
    growthPercent,
    slopeMbPerCycle,
    javaGrowthMb,
    nativeGrowthMb,
    graphicsGrowthMb,
    monotonicIncreases,
    recommendations,
  };
}
