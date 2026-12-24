import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  distillCpuProfileData,
  type DistilledCpuProfile,
  type RawCpuProfile,
} from "./cpuProfile.js";

export interface CdpTarget {
  id?: string;
  title?: string;
  description?: string;
  type?: string;
  webSocketDebuggerUrl?: string;
}

export interface CaptureHermesOptions {
  metroHost?: string;
  metroPort?: number;
  wsUrl?: string;
  durationMs?: number;
  topN?: number;
  includeInternal?: boolean;
  savePath?: string;
}

export interface CaptureHermesResult extends DistilledCpuProfile {
  wsUrl: string;
  targetTitle: string;
  captureDurationMs: number;
  savedTo?: string;
}

const ALLOWED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function assertValidMetroEndpoint(host: string, port: number): void {
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Unsupported metroHost "${host}". Only loopback hosts (127.0.0.1, localhost, ::1) are allowed.`,
    );
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid metroPort: ${port}. Expected 1..65535.`);
  }
}

export function assertValidWsUrl(wsUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`Invalid CDP WebSocket URL: "${wsUrl}".`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(
      `Unsupported CDP WebSocket protocol "${parsed.protocol}". Expected ws: or wss:.`,
    );
  }
  const normalizedHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!ALLOWED_LOCAL_HOSTS.has(normalizedHost)) {
    throw new Error(
      `Unsupported CDP WebSocket host "${parsed.hostname}". Only loopback hosts (127.0.0.1, localhost, ::1) are allowed.`,
    );
  }
}

export function selectHermesTarget(targets: CdpTarget[]): CdpTarget | null {
  const withWs = targets.filter((t) => Boolean(t.webSocketDebuggerUrl));
  if (withWs.length === 0) return null;

  const hermesMatch = withWs.find((t) =>
    `${t.title ?? ""} ${t.description ?? ""}`.toLowerCase().includes("hermes"),
  );
  if (hermesMatch) return hermesMatch;

  const rnMatch = withWs.find((t) =>
    `${t.title ?? ""} ${t.description ?? ""}`
      .toLowerCase()
      .includes("react native"),
  );
  return rnMatch ?? withWs[0] ?? null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonTargets(
  host: string,
  port: number,
): Promise<CdpTarget[]> {
  const url = `http://${host}:${port}/json/list`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Metro CDP target endpoint returned HTTP ${res.status}.`);
    }
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) {
      throw new Error("Metro /json/list did not return an array.");
    }
    return data as CdpTarget[];
  } finally {
    clearTimeout(timeoutId);
  }
}

function sendCdpCommand(
  ws: WebSocket,
  id: number,
  method: string,
  pending: Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >,
  timeoutMs = 10_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    pending.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    ws.send(JSON.stringify({ id, method }));
  });
}

function openWebSocket(wsUrl: string, timeoutMs = 5000): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
      }
      reject(new Error(`Timed out connecting to Hermes CDP at ${wsUrl}.`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`Failed to connect to Hermes CDP at ${wsUrl}.`));
    });
  });
}

export async function captureHermesCpuProfile(
  options: CaptureHermesOptions = {},
): Promise<CaptureHermesResult> {
  const metroHost = options.metroHost ?? "127.0.0.1";
  const metroPort = options.metroPort ?? 8081;
  const durationMs = options.durationMs ?? 5000;
  const topN = options.topN ?? 10;
  const includeInternal = options.includeInternal ?? false;

  if (!Number.isInteger(durationMs) || durationMs < 500 || durationMs > 30000) {
    throw new Error(`Invalid durationMs: ${durationMs}. Expected 500..30000.`);
  }

  let wsUrl = options.wsUrl;
  let targetTitle = "direct-ws";

  if (!wsUrl) {
    assertValidMetroEndpoint(metroHost, metroPort);
    const targets = await fetchJsonTargets(metroHost, metroPort);
    const target = selectHermesTarget(targets);
    if (!target?.webSocketDebuggerUrl) {
      throw new Error(
        `No debuggable Hermes/React Native target found at http://${metroHost}:${metroPort}/json/list.`,
      );
    }
    wsUrl = target.webSocketDebuggerUrl;
    targetTitle = target.title ?? target.description ?? "hermes";
  }

  assertValidWsUrl(wsUrl);
  const ws = await openWebSocket(wsUrl);
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id !== "number") return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? "CDP error"));
      } else {
        entry.resolve(msg.result);
      }
    } catch {
    }
  });

  try {
    await sendCdpCommand(ws, 1, "Profiler.enable", pending);
    await sendCdpCommand(ws, 2, "Profiler.start", pending);
    await delay(durationMs);
    const stopResult = (await sendCdpCommand(
      ws,
      3,
      "Profiler.stop",
      pending,
      15_000,
    )) as { profile?: RawCpuProfile };

    if (!stopResult?.profile || !Array.isArray(stopResult.profile.nodes)) {
      throw new Error("Hermes CDP Profiler.stop returned no profile data.");
    }

    let savedTo: string | undefined;
    if (options.savePath) {
      const resolved = path.resolve(options.savePath);
      await writeFile(
        resolved,
        JSON.stringify(stopResult.profile, null, 2),
        "utf8",
      );
      savedTo = resolved.replaceAll("\\", "/");
    }

    const distilled = distillCpuProfileData(
      stopResult.profile,
      topN,
      includeInternal,
    );

    return {
      wsUrl,
      targetTitle,
      captureDurationMs: durationMs,
      ...(savedTo ? { savedTo } : {}),
      ...distilled,
    };
  } finally {
    try {
      ws.close();
    } catch {
    }
  }
}
