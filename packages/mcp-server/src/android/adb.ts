import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  analyzeMemoryTrend,
  type MemorySample,
} from "../analysis/memoryLeak.js";
import {
  parseAdbDevices,
  parseColdStart,
  parseCpuUsage,
  parseForegroundApp,
  parseGfxInfo,
  parseMemInfo,
  parseWmSize,
} from "./parsers.js";
import type {
  AndroidDevice,
  ColdStartMetrics,
  GfxInfoMetrics,
  MemInfoMetrics,
} from "./types.js";

const execFileAsync = promisify(execFile);
const ADB_TIMEOUT_MS = 15_000;
const PACKAGE_NAME_PATTERN = /^[a-zA-Z0-9._]+$/;
const COMPONENT_PATTERN = /^[a-zA-Z0-9._/$]+$/;
const SERIAL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;

function assertValidPackageName(packageName: string): void {
  if (!PACKAGE_NAME_PATTERN.test(packageName)) {
    throw new Error(`Invalid Android package name: ${packageName}`);
  }
}

function assertValidComponent(component: string): void {
  if (!COMPONENT_PATTERN.test(component)) {
    throw new Error(`Invalid Android component name: ${component}`);
  }
}

export function assertValidSerial(serial: string): void {
  if (!SERIAL_PATTERN.test(serial)) {
    throw new Error(`Invalid Android device serial: ${serial}`);
  }
}

export async function runAdb(args: string[], serial?: string): Promise<string> {
  if (serial !== undefined) {
    assertValidSerial(serial);
  }
  const fullArgs = serial ? ["-s", serial, ...args] : args;
  const options = { timeout: ADB_TIMEOUT_MS, maxBuffer: 2_000_000 };
  try {
    return (await execFileAsync("adb", fullArgs, options)).stdout;
  } catch (err) {
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !sdk) throw err;
    const binary = process.platform === "win32" ? "adb.exe" : "adb";
    return (await execFileAsync(path.join(sdk, "platform-tools", binary), fullArgs, options)).stdout;
  }
}

export async function listAndroidDevices(): Promise<AndroidDevice[]> {
  const output = await runAdb(["devices"]);
  return parseAdbDevices(output);
}

export async function listAndroidDevicesWithForeground(): Promise<
  (AndroidDevice & {
    foregroundPackage?: string | null;
    foregroundActivity?: string | null;
  })[]
> {
  const devices = await listAndroidDevices();
  return Promise.all(
    devices.map(async (device) => {
      if (device.state !== "device") return device;
      try {
        const out = await runAdb(
          ["shell", "dumpsys", "activity", "activities"],
          device.serial,
        );
        return { ...device, ...parseForegroundApp(out) };
      } catch {
        return device;
      }
    }),
  );
}

export async function resolveDeviceSerial(serial?: string): Promise<string> {
  if (serial) {
    assertValidSerial(serial);
    return serial;
  }
  const devices = await listAndroidDevices();
  const online = devices.find((d) => d.state === "device");
  if (!online) {
    throw new Error(
      "No online Android device or emulator found via adb devices.",
    );
  }
  return online.serial;
}

export async function getAndroidPerfSnapshot(
  packageName: string,
  serial?: string,
  resetGfx = false,
): Promise<{
  serial: string;
  packageName: string;
  gfx: GfxInfoMetrics;
  memory: MemInfoMetrics;
}> {
  assertValidPackageName(packageName);
  const deviceSerial = await resolveDeviceSerial(serial);

  if (resetGfx) {
    await runAdb(
      ["shell", "dumpsys", "gfxinfo", packageName, "reset"],
      deviceSerial,
    );
  }

  const [gfxOutput, memOutput] = await Promise.all([
    runAdb(["shell", "dumpsys", "gfxinfo", packageName], deviceSerial),
    runAdb(["shell", "dumpsys", "meminfo", packageName], deviceSerial),
  ]);

  const gfx = parseGfxInfo(gfxOutput);
  if (!gfx.processFound) {
    throw new Error(
      `No running Android process found for package "${packageName}" on ${deviceSerial}. Launch the app first.`,
    );
  }

  return {
    serial: deviceSerial,
    packageName,
    gfx,
    memory: parseMemInfo(memOutput),
  };
}

function assertCoord(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 20000) {
    throw new Error(`Invalid ${label} coordinate: ${value}`);
  }
  return value;
}

export async function tapAndroid(
  x: number,
  y: number,
  serial?: string,
): Promise<{ serial: string; x: number; y: number }> {
  const safeX = assertCoord(x, "x");
  const safeY = assertCoord(y, "y");
  const deviceSerial = await resolveDeviceSerial(serial);
  await runAdb(
    ["shell", "input", "tap", String(safeX), String(safeY)],
    deviceSerial,
  );
  return { serial: deviceSerial, x: safeX, y: safeY };
}

export async function swipeAndroid(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
  serial?: string,
): Promise<{
  serial: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  durationMs: number;
}> {
  const sx1 = assertCoord(x1, "x1");
  const sy1 = assertCoord(y1, "y1");
  const sx2 = assertCoord(x2, "x2");
  const sy2 = assertCoord(y2, "y2");
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 10000) {
    throw new Error(`Invalid swipe durationMs: ${durationMs}`);
  }
  const deviceSerial = await resolveDeviceSerial(serial);
  await runAdb(
    [
      "shell",
      "input",
      "swipe",
      String(sx1),
      String(sy1),
      String(sx2),
      String(sy2),
      String(durationMs),
    ],
    deviceSerial,
  );
  return {
    serial: deviceSerial,
    x1: sx1,
    y1: sy1,
    x2: sx2,
    y2: sy2,
    durationMs,
  };
}

export async function setupAdbReverse(
  port: number,
  serial?: string,
): Promise<{ serial: string; port: number; output: string }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid TCP port for adb reverse: ${port}`);
  }
  const deviceSerial = await resolveDeviceSerial(serial);
  const spec = `tcp:${port}`;
  const output = await runAdb(["reverse", spec, spec], deviceSerial);
  return { serial: deviceSerial, port, output: output.trim() };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface StressScrollOptions {
  packageName: string;
  swipes?: number;
  direction?: "down" | "up" | "alternate";
  swipeDurationMs?: number;
  pauseMs?: number;
  serial?: string;
}

export async function stressScrollAndroid(
  options: StressScrollOptions,
  window?: { start(): Promise<void>; stop(): Promise<void> },
) {
  const { packageName, serial } = options;
  const swipes = options.swipes ?? 8;
  const direction = options.direction ?? "alternate";
  const swipeDurationMs = options.swipeDurationMs ?? 300;
  const pauseMs = options.pauseMs ?? 200;

  assertValidPackageName(packageName);
  if (!Number.isInteger(swipes) || swipes < 1 || swipes > 50) {
    throw new Error(`Invalid swipes count: ${swipes}. Expected 1..50.`);
  }
  if (
    !Number.isInteger(swipeDurationMs) ||
    swipeDurationMs < 50 ||
    swipeDurationMs > 3000
  ) {
    throw new Error(`Invalid swipeDurationMs: ${swipeDurationMs}. Expected 50..3000.`);
  }
  if (!Number.isInteger(pauseMs) || pauseMs < 0 || pauseMs > 5000) {
    throw new Error(`Invalid pauseMs: ${pauseMs}. Expected 0..5000.`);
  }

  const deviceSerial = await resolveDeviceSerial(serial);
  const sizeOutput = await runAdb(["shell", "wm", "size"], deviceSerial);
  const measuredSize = parseWmSize(sizeOutput);
  if (window && !measuredSize) throw new Error("Cannot determine device dimensions for repeatable swipes.");
  const size = measuredSize ?? { width: 1080, height: 2400 };
  const centerX = Math.round(size.width / 2);
  const topY = Math.round(size.height * 0.25);
  const bottomY = Math.round(size.height * 0.75);

  const memBeforeOut = await runAdb(
    ["shell", "dumpsys", "meminfo", packageName],
    deviceSerial,
  );
  const memoryBefore = parseMemInfo(memBeforeOut);
  await Promise.all([
    runAdb(["shell", "dumpsys", "gfxinfo", packageName, "reset"], deviceSerial),
    window?.start(),
  ]);

  const cpuSamples: number[] = [];
  const sampleStep = Math.max(1, Math.floor(swipes / 3));

  for (let i = 0; i < swipes; i++) {
    const moveDown =
      direction === "down"
        ? true
        : direction === "up"
          ? false
          : i % 2 === 0;
    const y1 = moveDown ? bottomY : topY;
    const y2 = moveDown ? topY : bottomY;

    await runAdb(
      [
        "shell",
        "input",
        "swipe",
        String(centerX),
        String(y1),
        String(centerX),
        String(y2),
        String(swipeDurationMs),
      ],
      deviceSerial,
    );

    if (!window && ((i + 1) % sampleStep === 0 || i === swipes - 1)) {
      try {
        const topOut = await runAdb(["shell", "top", "-b", "-n", "1"], deviceSerial);
        const cpu = parseCpuUsage(topOut, packageName);
        if (cpu.cpuPercent !== null) {
          cpuSamples.push(cpu.cpuPercent);
        }
      } catch {
      }
    }

    if (pauseMs > 0 && i < swipes - 1) {
      await delay(pauseMs);
    }
  }

  const [gfxOutput, memAfterOut] = await Promise.all([
    runAdb(["shell", "dumpsys", "gfxinfo", packageName], deviceSerial),
    runAdb(["shell", "dumpsys", "meminfo", packageName], deviceSerial),
    window?.stop(),
  ]);

  const gfx = parseGfxInfo(gfxOutput);
  if (!gfx.processFound) {
    throw new Error(
      `No running Android process found for package "${packageName}" on ${deviceSerial}. Launch the app first.`,
    );
  }
  const memoryAfter = parseMemInfo(memAfterOut);

  const cpuAvgPercent =
    cpuSamples.length > 0
      ? Math.round(
          (cpuSamples.reduce((a, b) => a + b, 0) / cpuSamples.length) * 100,
        ) / 100
      : null;
  const cpuMaxPercent =
    cpuSamples.length > 0 ? Math.max(...cpuSamples) : null;
  const memoryDeltaPssMb =
    memoryBefore.totalPssMb !== null && memoryAfter.totalPssMb !== null
      ? Math.round((memoryAfter.totalPssMb - memoryBefore.totalPssMb) * 100) /
        100
      : null;

  let verdict: "SMOOTH" | "MODERATE_JANK" | "JANKY" | "INSUFFICIENT_DATA" =
    "SMOOTH";
  if (gfx.totalFrames === 0 || gfx.jankPercent === null || gfx.p95Ms === null) {
    verdict = "INSUFFICIENT_DATA";
  } else if (gfx.jankPercent > 15 || (gfx.p95Ms !== null && gfx.p95Ms > 33)) {
    verdict = "JANKY";
  } else if (gfx.jankPercent > 5 || (gfx.p95Ms !== null && gfx.p95Ms > 16.6)) {
    verdict = "MODERATE_JANK";
  }

  return {
    serial: deviceSerial,
    packageName,
    screenSize: size,
    swipes,
    direction,
    verdict,
    cpu: {
      samples: cpuSamples,
      avgPercent: cpuAvgPercent,
      maxPercent: cpuMaxPercent,
    },
    gfx,
    memoryBefore,
    memoryAfter,
    memoryDeltaPssMb,
  };
}

export interface LeakCycleOptions {
  packageName: string;
  openX: number;
  openY: number;
  cycles?: number;
  settleMs?: number;
  triggerTrimMemory?: boolean;
  serial?: string;
}

export async function runAndroidLeakCycle(options: LeakCycleOptions) {
  const { packageName, serial } = options;
  const openX = assertCoord(options.openX, "openX");
  const openY = assertCoord(options.openY, "openY");
  const cycles = options.cycles ?? 5;
  const settleMs = options.settleMs ?? 800;
  const triggerTrimMemory = options.triggerTrimMemory ?? true;

  assertValidPackageName(packageName);
  if (!Number.isInteger(cycles) || cycles < 3 || cycles > 20) {
    throw new Error(`Invalid cycles count: ${cycles}. Expected 3..20.`);
  }
  if (!Number.isInteger(settleMs) || settleMs < 100 || settleMs > 10000) {
    throw new Error(`Invalid settleMs: ${settleMs}. Expected 100..10000.`);
  }

  const deviceSerial = await resolveDeviceSerial(serial);
  const samples: MemorySample[] = [];
  let trimWarnings = 0;

  for (let i = 1; i <= cycles; i++) {
    await runAdb(
      ["shell", "input", "tap", String(openX), String(openY)],
      deviceSerial,
    );
    await delay(settleMs);
    await runAdb(["shell", "input", "keyevent", "4"], deviceSerial);
    await delay(settleMs);

    if (triggerTrimMemory) {
      try {
        await runAdb(
          ["shell", "am", "send-trim-memory", packageName, "RUNNING_LOW"],
          deviceSerial,
        );
        await delay(250);
      } catch {
        trimWarnings += 1;
      }
    }

    const memOut = await runAdb(
      ["shell", "dumpsys", "meminfo", packageName],
      deviceSerial,
    );
    const mem = parseMemInfo(memOut);
    if (mem.totalPssMb === null) {
      throw new Error(
        `Could not read TOTAL PSS for "${packageName}" on cycle ${i}. Ensure the app is still running.`,
      );
    }

    samples.push({
      label: `cycle-${i}`,
      totalPssMb: mem.totalPssMb,
      javaHeapMb: mem.javaHeapMb,
      nativeHeapMb: mem.nativeHeapMb,
      graphicsMb: mem.graphicsMb,
    });
  }

  const report = analyzeMemoryTrend(samples);

  return {
    serial: deviceSerial,
    packageName,
    cycles,
    trimWarnings,
    samples,
    report,
  };
}

export async function measureAndroidColdStart(
  packageName: string,
  activityName = ".MainActivity",
  serial?: string,
): Promise<{ serial: string; coldStart: ColdStartMetrics }> {
  assertValidPackageName(packageName);
  assertValidComponent(activityName);
  const deviceSerial = await resolveDeviceSerial(serial);
  const component = `${packageName}/${activityName}`;

  await runAdb(["shell", "am", "force-stop", packageName], deviceSerial);
  const output = await runAdb(
    ["shell", "am", "start", "-W", "-n", component],
    deviceSerial,
  );

  return {
    serial: deviceSerial,
    coldStart: parseColdStart(output, component),
  };
}
