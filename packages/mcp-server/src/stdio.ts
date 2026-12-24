#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";
import { startHttpCollector } from "./telemetry/httpCollector.js";
import { TelemetryStore } from "./telemetry/store.js";

async function main() {
  const store = new TelemetryStore();
  const collector = startHttpCollector(store);

  const shutdown = () => {
    collector.close(() => {
      process.exit(0);
    });
    collector.closeAllConnections?.();
    setTimeout(() => process.exit(0), 500).unref();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("close", shutdown);

  await serveStdio(() => createServer(store));
}

main().catch((err) => {
  console.error("MCP server error:", err);
  process.exit(1);
});
