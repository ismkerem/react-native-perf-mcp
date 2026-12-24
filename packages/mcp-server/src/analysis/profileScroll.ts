import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  listAndroidDevices,
  runAdb,
  stressScrollAndroid,
} from "../android/adb.js";
import {
  openScrollProfiler,
  summarizeScrollProfile,
  withScrollDevice,
} from "../trace/scrollProfile.js";
import type { RawCpuProfile } from "../trace/cpuProfile.js";

export const ScrollOptions = z.object({
  packageName: z.string().regex(/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+$/),
  phase: z.enum(["before", "after"]),
  baseline: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  serial: z.string().min(1).optional(),
  metroPort: z.number().int().min(1).max(65535).default(8081),
  swipes: z.number().int().min(1).max(50).default(8),
  runs: z.number().int().min(1).max(7).default(3),
  maxJankIncreasePp: z.number().min(0).max(100).default(2),
  maxJsIncreaseMsPerSwipe: z.number().nonnegative().default(5),
});

const Profile = z.object({
  samples: z.number().int().positive(),
  sampledMs: z.number().positive(),
  functionSampleMs: z.number().nonnegative(),
  topFunctions: z.array(
    z.object({
      functionName: z.string(),
      location: z.string(),
      selfTimeMs: z.number(),
      selfTimePercent: z.number(),
      hitCount: z.number(),
    }),
  ),
});
const ScrollRun = z.object({
  startedAt: z.number(),
  endedAt: z.number(),
  activity: z.string(),
  buildMode: z.string(),
  width: z.number(),
  height: z.number(),
  frames: z.number().int().nonnegative(),
  jankPercent: z.number().min(0).max(100).nullable(),
  p95Ms: z.number().nullable(),
  pssDeltaMb: z.number().nullable(),
  js: Profile.nullable(),
  issues: z.array(z.string()),
});
const Capture = z.object({
  version: z.literal(1),
  packageName: z.string(),
  serial: z.string(),
  swipes: z.number().int().positive(),
  runs: z.array(ScrollRun).nonempty(),
});
type Capture = z.infer<typeof Capture>;
type Options = z.output<typeof ScrollOptions>;

async function foreground(serial: string, packageName: string) {
  const activities = await runAdb(
    ["shell", "dumpsys", "activity", "activities"],
    serial,
  );
  const resumed = activities
    .split(/\r?\n/)
    .filter((l) =>
      /(?:topResumedActivity|mResumedActivity|ResumedActivity)\s*[:=]/.test(l),
    );
  const component = resumed
    .map((l) => l.match(/\s([\w.]+\/[\w.$]+)(?:\s|\})/)?.[1])
    .find((c) => c?.startsWith(packageName + "/"));
  if (!component)
    throw new Error(
      "Open the scroll screen in the foreground on " + serial + ".",
    );
  return component;
}

async function captureRun(
  opts: Options,
  serial: string,
  verify: Parameters<typeof openScrollProfiler>[2],
) {
  const pkg = opts.packageName;
  const [activity, packageInfo, pid] = await Promise.all([
    foreground(serial, pkg),
    runAdb(["shell", "dumpsys", "package", pkg], serial),
    runAdb(["shell", "pidof", pkg], serial),
  ]);
  const flags = packageInfo.match(/^\s*(?:pkgFlags|flags)\s*=\s*\[([^\]]*)\]/m);
  const buildMode = flags
    ? /\bDEBUGGABLE\b/.test(flags[1]!)
      ? "debuggable"
      : "non-debuggable"
    : "unknown";
  const issues: string[] = [];
  let js: z.infer<typeof Profile> | null = null;
  let connection: Awaited<ReturnType<typeof openScrollProfiler>> | undefined;
  let recording = false;
  let startedAt = 0,
    endedAt = 0;
  try {
    try {
      connection = await openScrollProfiler(pkg, opts.metroPort, verify);
    } catch (err) {
      issues.push(
        "JS unavailable on Metro port " + opts.metroPort + ": " + String(err),
      );
    }
    const android = await stressScrollAndroid(
      { packageName: pkg, serial, swipes: opts.swipes },
      {
        async start() {
          if (connection) {
            try {
              await connection.command("Profiler.start");
              recording = true;
            } catch (err) {
              issues.push("JS start failed: " + String(err));
            }
          }
          startedAt = Date.now();
        },
        async stop() {
          endedAt = Date.now();
          if (!connection || !recording) return;
          try {
            const result = (await connection.command("Profiler.stop")) as {
              profile?: RawCpuProfile;
            };
            recording = false;
            js = summarizeScrollProfile(result.profile);
          } catch (err) {
            issues.push("JS sample unavailable: " + String(err));
          }
        },
      },
    );
    const [finalActivity, finalPid] = await Promise.all([
      foreground(serial, pkg),
      runAdb(["shell", "pidof", pkg], serial),
    ]);
    if (finalActivity !== activity || finalPid.trim() !== pid.trim())
      issues.push("App process or activity changed during the scroll.");
    return ScrollRun.parse({
      startedAt,
      endedAt,
      activity,
      buildMode,
      ...android.screenSize,
      frames: android.gfx.totalFrames,
      jankPercent: android.gfx.jankPercent,
      p95Ms: android.gfx.p95Ms,
      pssDeltaMb: android.memoryDeltaPssMb,
      js,
      issues,
    });
  } finally {
    if (recording && connection)
      await connection.command("Profiler.stop").catch(() => {});
    connection?.close();
  }
}

function median(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

function issuesFor(captures: Capture[]) {
  const issues = new Set<string>();
  const first = captures[0]!;
  const reference = first.runs[0]!;
  for (const c of captures) {
    if (
      c.packageName !== first.packageName ||
      c.serial !== first.serial ||
      c.swipes !== first.swipes ||
      c.runs.length !== first.runs.length
    )
      issues.add("Package, device, swipe count and run count must match.");
    for (const r of c.runs) {
      for (const issue of r.issues) issues.add(issue);
      if (!r.js || r.js.samples < 10)
        issues.add("Need at least 10 timed Hermes samples in every run.");
      if (r.frames < 10 || r.jankPercent === null || r.p95Ms === null)
        issues.add(
          "Need at least 10 Android frames with jank and p95 measurements.",
        );
      if (
        r.activity !== reference.activity ||
        r.width !== reference.width ||
        r.height !== reference.height ||
        r.buildMode === "unknown" ||
        r.buildMode !== reference.buildMode
      )
        issues.add("Activity, screen size and build mode must match.");
    }
  }
  return [...issues];
}

function summarize(c: Capture) {
  return {
    medianJankPercent: median(c.runs.map((r) => r.jankPercent!)),
    medianP95Ms: median(c.runs.map((r) => r.p95Ms!)),
    medianJsMsPerSwipe: median(
      c.runs.map((r) => r.js!.functionSampleMs / c.swipes),
    ),
  };
}

export async function profileScroll(input: z.input<typeof ScrollOptions>) {
  const opts = ScrollOptions.parse(input);
  const directory = path.resolve(
    process.env.RN_PERF_SCROLL_DIR || ".rn-perf/scroll",
  );
  const file = path.join(directory, "scroll-" + opts.baseline + ".json");
  let before: Capture | undefined;
  if (opts.phase === "after") {
    try {
      before = Capture.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (err) {
      throw new Error(
        "Cannot read scroll baseline " + file + ": " + String(err),
      );
    }
  }
  const devices = (await listAndroidDevices()).filter(
    (d) => d.state === "device" && (!opts.serial || d.serial === opts.serial),
  );
  if (devices.length !== 1)
    throw new Error(
      "Select one online Android device with serial; found " +
        devices.length +
        ".",
    );
  const serial = devices[0]!.serial;
  return withScrollDevice(serial, async (verify) => {
    const runs = [];
    for (let i = 0; i < opts.runs; i++)
      runs.push(await captureRun(opts, serial, verify));
    const current = Capture.parse({
      version: 1,
      packageName: opts.packageName,
      serial,
      swipes: opts.swipes,
      runs,
    });
    const issues = issuesFor(before ? [before, current] : [current]);
    if (!before) {
      await mkdir(directory, { recursive: true });
      const tmp = file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(tmp, JSON.stringify(current), { flag: "wx" });
        await rename(tmp, file);
      } finally {
        await rm(tmp, { force: true });
      }
      return {
        status: issues.length ? "INSUFFICIENT_DATA" : "BASELINE_SAVED",
        file,
        issues,
        current,
      };
    }
    if (issues.length)
      return { status: "INSUFFICIENT_DATA", file, issues, before, current };
    const baseline = summarize(before),
      after = summarize(current);
    const jankDeltaPp = after.medianJankPercent - baseline.medianJankPercent;
    const jsDeltaMsPerSwipe =
      after.medianJsMsPerSwipe - baseline.medianJsMsPerSwipe;
    const budgets = {
      maxJankIncreasePp: opts.maxJankIncreasePp,
      maxJsIncreaseMsPerSwipe: opts.maxJsIncreaseMsPerSwipe,
    };
    const failed =
      jankDeltaPp > budgets.maxJankIncreasePp ||
      jsDeltaMsPerSwipe > budgets.maxJsIncreaseMsPerSwipe;
    return {
      status: failed ? "FAIL" : "PASS",
      file,
      budgets,
      baseline,
      after,
      jankDeltaPp,
      jsDeltaMsPerSwipe,
      before,
      current,
    };
  });
}
