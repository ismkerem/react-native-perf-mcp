import type {
  AndroidDevice,
  ColdStartMetrics,
  GfxInfoMetrics,
  MemInfoMetrics,
} from "./types.js";

function toMb(kb: number | null): number | null {
  if (kb === null) return null;
  return Math.round((kb / 1024) * 100) / 100;
}

function matchInt(text: string, pattern: RegExp): number | null {
  const match = text.match(pattern);
  if (!match || !match[1]) return null;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) ? value : null;
}

export function parseAdbDevices(output: string): AndroidDevice[] {
  const devices: AndroidDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      devices.push({ serial: parts[0], state: parts[1] });
    }
  }
  return devices;
}

export function parseGfxInfo(output: string): GfxInfoMetrics {
  const totalFrames = matchInt(output, /Total frames rendered:\s*(\d+)/i) ?? 0;
  const jankyMatch = output.match(
    /Janky frames:\s*(\d+)\s*\(([\d.]+)%\)/i,
  );
  const jankyFrames = jankyMatch ? Number.parseInt(jankyMatch[1] ?? "0", 10) : 0;
  const jankPercent = jankyMatch
    ? Number.parseFloat(jankyMatch[2] ?? "0")
    : 0;

  return {
    totalFrames,
    jankyFrames,
    jankPercent,
    p50Ms: matchInt(output, /50th percentile:\s*(\d+)ms/i),
    p90Ms: matchInt(output, /90th percentile:\s*(\d+)ms/i),
    p95Ms: matchInt(output, /95th percentile:\s*(\d+)ms/i),
    p99Ms: matchInt(output, /99th percentile:\s*(\d+)ms/i),
    missedVsync: matchInt(output, /Number Missed Vsync:\s*(\d+)/i) ?? 0,
    slowUiThread: matchInt(output, /Number Slow UI thread:\s*(\d+)/i) ?? 0,
  };
}

export function parseMemInfo(output: string): MemInfoMetrics {
  return {
    totalPssMb: toMb(matchInt(output, /TOTAL\s+PSS:\s*(\d+)/i) ?? matchInt(output, /TOTAL:\s*(\d+)/i)),
    javaHeapMb: toMb(matchInt(output, /Java Heap:\s*(\d+)/i)),
    nativeHeapMb: toMb(matchInt(output, /Native Heap:\s*(\d+)/i)),
    graphicsMb: toMb(matchInt(output, /Graphics:\s*(\d+)/i)),
  };
}

export function parseColdStart(
  output: string,
  component: string,
): ColdStartMetrics {
  const launchStateMatch = output.match(/LaunchState:\s*(\S+)/i);
  return {
    component,
    totalTimeMs: matchInt(output, /TotalTime:\s*(\d+)/i),
    waitTimeMs: matchInt(output, /WaitTime:\s*(\d+)/i),
    launchState: launchStateMatch?.[1] ?? null,
  };
}
