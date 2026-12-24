import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  parseAdbDevices,
  parseColdStart,
  parseGfxInfo,
  parseMemInfo,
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

async function runAdb(args: string[], serial?: string): Promise<string> {
  if (serial !== undefined) {
    assertValidSerial(serial);
  }
  const fullArgs = serial ? ["-s", serial, ...args] : args;
  const { stdout } = await execFileAsync("adb", fullArgs, {
    timeout: ADB_TIMEOUT_MS,
    maxBuffer: 2_000_000,
  });
  return stdout;
}

export async function listAndroidDevices(): Promise<AndroidDevice[]> {
  const output = await runAdb(["devices"]);
  return parseAdbDevices(output);
}

async function resolveDeviceSerial(serial?: string): Promise<string> {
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
