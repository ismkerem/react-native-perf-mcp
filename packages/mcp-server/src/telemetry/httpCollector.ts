import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  DEFAULT_COLLECTOR_PORT,
  TelemetryBatchSchema,
} from "@react-native-perf-mcp/shared";
import type { TelemetryStore } from "./store.js";

const MAX_BODY_BYTES = 1_000_000;

function sendJson(res: ServerResponse, statusCode: number, data: unknown) {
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
      throw new Error("Payload too large");
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString("utf8");
  return JSON.parse(rawText);
}

export function startHttpCollector(
  store: TelemetryStore,
  port = Number(process.env.RN_PERF_PORT ?? DEFAULT_COLLECTOR_PORT),
) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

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
            details: parsed.error.flatten(),
          });
          return;
        }

        const result = store.ingestBatch(parsed.data);
        sendJson(res, 202, result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.on("error", (err) => {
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
