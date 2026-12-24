import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";

async function main() {
  await serveStdio(() => createServer());
}

main().catch((err) => {
  console.error("MCP server error:", err);
  process.exit(1);
});
