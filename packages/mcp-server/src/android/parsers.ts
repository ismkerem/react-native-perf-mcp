import type {
  AndroidDevice,
  ColdStartMetrics,
  CpuSampleMetrics,
  GfxInfoMetrics,
  MemInfoMetrics,
  ScreenSize,
} from "./types.js";

function toMb(kb: number | null): number | null {
  if (kb === null) return null;
  return Math.round((kb / 1024) * 100) / 100;
}

function matchInt(text: string, pattern: RegExp): number | null {
  const match = text.match(pattern);
  if (!match || !match[1]) return null;
  const normalized = match[1].replaceAll(",", "");
  const value = Number.parseInt(normalized, 10);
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
  const processFound = !/No process found for:/i.test(output);
  const totalFrames = matchInt(output, /Total frames rendered:\s*([\d,]+)/i) ?? 0;
  const jankyMatch = output.match(
    /Janky frames:\s*([\d,]+)\s*\(([\d.]+)%\)/i,
  );
  const jankyFrames = jankyMatch
    ? Number.parseInt((jankyMatch[1] ?? "0").replaceAll(",", ""), 10)
    : 0;
  const jankPercent = jankyMatch
    ? Number.parseFloat(jankyMatch[2] ?? "0")
    : null;

  return {
    processFound,
    totalFrames,
    jankyFrames,
    jankPercent,
    // Android reports 4950ms sentinel percentiles when zero frames were rendered.
    p50Ms: totalFrames === 0 ? null : matchInt(output, /50th percentile:\s*([\d,]+)ms/i),
    p90Ms: totalFrames === 0 ? null : matchInt(output, /90th percentile:\s*([\d,]+)ms/i),
    p95Ms: totalFrames === 0 ? null : matchInt(output, /95th percentile:\s*([\d,]+)ms/i),
    p99Ms: totalFrames === 0 ? null : matchInt(output, /99th percentile:\s*([\d,]+)ms/i),
    missedVsync: matchInt(output, /Number Missed Vsync:\s*([\d,]+)/i) ?? 0,
    slowUiThread: matchInt(output, /Number Slow UI thread:\s*([\d,]+)/i) ?? 0,
  };
}

export function parseMemInfo(output: string): MemInfoMetrics {
  return {
    totalPssMb: toMb(
      matchInt(output, /TOTAL\s+PSS:\s*([\d,]+)/i) ??
        matchInt(output, /^\s*TOTAL:\s*([\d,]+)/im),
    ),
    javaHeapMb: toMb(matchInt(output, /Java Heap:\s*([\d,]+)/i)),
    nativeHeapMb: toMb(matchInt(output, /Native Heap:\s*([\d,]+)/i)),
    graphicsMb: toMb(matchInt(output, /Graphics:\s*([\d,]+)/i)),
  };
}

export function parseColdStart(
  output: string,
  component: string,
): ColdStartMetrics {
  const errorMatch = output.match(/^Error.*$/im);
  if (errorMatch) {
    throw new Error(`adb am start failed: ${errorMatch[0].trim()}`);
  }
  const launchStateMatch = output.match(/LaunchState:\s*(\S+)/i);
  return {
    component,
    totalTimeMs: matchInt(output, /TotalTime:\s*([\d,]+)/i),
    waitTimeMs: matchInt(output, /WaitTime:\s*([\d,]+)/i),
    launchState: launchStateMatch?.[1] ?? null,
  };
}

export function parseWmSize(output: string): ScreenSize | null {
  const overrideMatch = output.match(/Override size:\s*(\d+)x(\d+)/i);
  const physicalMatch = output.match(/Physical size:\s*(\d+)x(\d+)/i);
  const match = overrideMatch ?? physicalMatch;
  if (!match || !match[1] || !match[2]) return null;
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

export function parseForegroundApp(output: string): {
  foregroundPackage: string | null;
  foregroundActivity: string | null;
} {
  for (const rawLine of output.split(/\r?\n/)) {
    if (
      !/(?:topResumedActivity|mResumedActivity|ResumedActivity)\s*[:=]/.test(
        rawLine,
      )
    ) {
      continue;
    }
    const component = rawLine.match(/\s([\w.]+\/[\w.$]+)(?:\s|\})/)?.[1];
    if (component) {
      const foregroundPackage = component.split("/")[0] ?? null;
      return { foregroundPackage, foregroundActivity: component };
    }
  }
  return { foregroundPackage: null, foregroundActivity: null };
}

export function parseCpuUsage(
  output: string,
  packageName: string,
): CpuSampleMetrics {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes(packageName)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 10) continue;
    const pid = Number.parseInt(parts[0] ?? "", 10);
    const args = parts[parts.length - 1] ?? "";
    if (!args.startsWith(packageName)) continue;
    const cpuRaw = parts[8];
    const cpu = cpuRaw !== undefined ? Number.parseFloat(cpuRaw) : Number.NaN;
    return {
      pid: Number.isFinite(pid) ? pid : null,
      cpuPercent: Number.isFinite(cpu) ? Math.round(cpu * 100) / 100 : null,
    };
  }
  return { pid: null, cpuPercent: null };
}
