import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";
import { startHttpCollector } from "./telemetry/httpCollector.js";
import { TelemetryStore } from "./telemetry/store.js";

async function main() {
  const store = new TelemetryStore();
  startHttpCollector(store);
  await serveStdio(() => createServer(store));
}

main().catch((err) => {
  console.error("MCP server error:", err);
  process.exit(1);
});
