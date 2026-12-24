#!/usr/bin/env node
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { runCli } from "./cli.js";
import { createServer } from "./server.js";
import { startHttpCollector } from "./telemetry/httpCollector.js";
import { TelemetryStore } from "./telemetry/store.js";

async function main() {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length > 0) {
    const exitCode = await runCli(cliArgs);
    process.exit(exitCode);
  }

  const persistPath =
    process.env.RN_PERF_SNAPSHOT_FILE?.trim() ||
    path.join(process.cwd(), ".rn-perf", "snapshots.json");
  const store = new TelemetryStore({ persistPath });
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
