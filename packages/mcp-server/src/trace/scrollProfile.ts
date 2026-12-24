import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { runAdb } from "../android/adb.js";
import { connectHermes, enableCpuProfiler, fetchJsonTargets } from "./hermesCdp.js";
import { distillCpuProfileData, type RawCpuProfile } from "./cpuProfile.js";

// A device-scoped lease also prevents overlapping CLI/MCP scrolls on this device.
// --no-rebind preserves any mapping we did not create.
const DEVICE_PORT = 43128;

type DeviceCheck = (send: (url: string) => Promise<unknown>) => Promise<void>;

export async function withScrollDevice<T>(
  serial: string,
  run: (verify: DeviceCheck) => Promise<T>,
) {
  let activeRoute: string | undefined;
  let seen: (() => void) | undefined;
  async function verify(send: (url: string) => Promise<unknown>) {
    activeRoute = "/" + randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const received = new Promise<void>((resolve, reject) => {
      seen = resolve;
      timer = setTimeout(
        () =>
          reject(
            new Error(
              "Metro target did not confirm the selected Android device.",
            ),
          ),
        2500,
      );
    });
    try {
      await Promise.all([
        received,
        send("http://127.0.0.1:" + DEVICE_PORT + activeRoute),
      ]);
    } finally {
      clearTimeout(timer);
      activeRoute = undefined;
      seen = undefined;
    }
  }
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== activeRoute) {
      res.writeHead(404).end();
      return;
    }
    seen?.();
    res
      .writeHead(204, { "Cache-Control": "no-store", Connection: "close" })
      .end();
  });
  let bound = false;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string")
      throw new Error("No local probe port.");
    await runAdb(
      ["reverse", "--no-rebind", "tcp:" + DEVICE_PORT, "tcp:" + addr.port],
      serial,
    );
    bound = true;
    return await run(verify);
  } finally {
    server.close();
    server.closeAllConnections();
    if (bound)
      await runAdb(["reverse", "--remove", "tcp:" + DEVICE_PORT], serial);
  }
}

export async function openScrollProfiler(
  packageName: string,
  metroPort: number,
  verify: DeviceCheck,
) {
  const targets = (await fetchJsonTargets("127.0.0.1", metroPort)).filter(
    (t) =>
      (t.appId ?? t.description) === packageName &&
      t.webSocketDebuggerUrl &&
      !/^Reanimated UI runtime\b/i.test(t.description ?? ""),
  );
  if (targets.length !== 1)
    throw new Error(
      "Expected one Metro target for " +
        packageName +
        "; found " +
        targets.length +
        ".",
    );
  const connection = await connectHermes(targets[0]!.webSocketDebuggerUrl!);
  try {
    // Hermes versions differ in their support for Runtime.evaluate(awaitPromise).
    // A one-use request observed on the chosen device's ADB tunnel is the acknowledgement.
    await verify((url) =>
      connection.command("Runtime.evaluate", {
        expression: "void fetch(" + JSON.stringify(url) + ").catch(() => {})",
      }),
    );
    await enableCpuProfiler(connection);
    return connection;
  } catch (err) {
    connection.close();
    throw err;
  }
}

export function summarizeScrollProfile(profile?: RawCpuProfile) {
  const samples = profile?.samples;
  const deltas = profile?.timeDeltas;
  if (
    !profile ||
    !samples?.length ||
    !deltas ||
    samples.length !== deltas.length ||
    !deltas.every((d) => Number.isFinite(d) && d >= 0)
  ) {
    throw new Error("Hermes returned no usable timed CPU samples.");
  }
  const nodes = new Set(profile.nodes.map((n) => n.id));
  if (!samples.every((id) => nodes.has(id)))
    throw new Error("Hermes returned unresolved CPU samples.");
  const summary = distillCpuProfileData(profile, 5);
  if (summary.totalDurationMs <= 0)
    throw new Error("Hermes returned no measured duration.");
  return {
    samples: samples.length,
    sampledMs: summary.totalDurationMs,
    // Same exclusions as the distiller: root, program, idle, and GC.
    functionSampleMs: Math.max(
      0,
      Math.round((summary.totalDurationMs - summary.filteredTimeMs) * 100) /
        100,
    ),
    topFunctions: summary.topFunctions,
  };
}
