import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  DEFAULT_COLLECTOR_PORT,
  TelemetryBatchSchema,
} from "@ismkerem/react-native-perf-mcp-shared";
import { z } from "zod";
import type { TelemetryStore } from "./store.js";

const MAX_BODY_BYTES = 1_000_000;

class PayloadTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "PayloadTooLargeError";
  }
}

export function resolveCollectorPort(raw = process.env.RN_PERF_PORT): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_COLLECTOR_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.error(
      `[rn-perf-mcp] Invalid RN_PERF_PORT="${raw}", falling back to ${DEFAULT_COLLECTOR_PORT}.`,
    );
    return DEFAULT_COLLECTOR_PORT;
  }
  return parsed;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (!rawText) {
    throw new Error("Request body is empty");
  }
  return JSON.parse(rawText);
}

export function startHttpCollector(
  store: TelemetryStore,
  port = resolveCollectorPort(),
) {
  const server = createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        port,
        counts: store.getLiveCounts(),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/telemetry") {
      try {
        const body = await readJsonBody(req);
        const parsed = TelemetryBatchSchema.safeParse(body);

        if (!parsed.success) {
          sendJson(res, 400, {
            error: "Invalid telemetry batch",
            details: z.flattenError(parsed.error),
          });
          return;
        }

        const result = store.ingestBatch(parsed.data);
        sendJson(res, 202, result);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message });
          req.destroy();
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[rn-perf-mcp] Port ${port} is already in use by another rn-perf-mcp instance. Set RN_PERF_PORT to isolate this instance.`,
      );
      return;
    }
    console.error(
      `[rn-perf-mcp] HTTP collector error on port ${port}:`,
      err.message,
    );
  });

  server.listen(port, "127.0.0.1", () => {
    console.error(
      `[rn-perf-mcp] Telemetry collector listening on http://127.0.0.1:${port}`,
    );
  });

  return server;
}
