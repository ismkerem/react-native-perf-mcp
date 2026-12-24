import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { scanPath } from "./analyzer/scanner.js";

export function createServer() {
  const server = new McpServer({
    name: "react-native-perf-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "ping_rn_perf",
    {
      description:
        "Verify that the rn-perf-mcp server is running and responsive.",
      inputSchema: z.object({
        message: z
          .string()
          .optional()
          .describe("Optional test message to echo back"),
      }),
    },
    async ({ message }) => {
      return {
        content: [
          {
            type: "text",
            text: `rn-perf-mcp is alive!${message ? ` Echo: ${message}` : ""}`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "scan_static_antipatterns",
    {
      description:
        "Scan a React Native file or directory using the TypeScript AST for common static performance anti-patterns (FlatList inline renderItem, missing keyExtractor, ScrollView with .map(), inline Context.Provider value, unscoped Zustand store hooks, inline style objects). Treat findings as investigation leads, not proof of runtime slowness.",
      inputSchema: z.object({
        targetPath: z
          .string()
          .describe("Absolute path to a React Native source file or directory"),
        maxFindings: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of findings to return (default: 25)"),
      }),
    },
    async ({ targetPath, maxFindings }) => {
      try {
        const limit = maxFindings ?? 25;
        const result = await scanPath(targetPath);
        const payload = {
          ...result,
          returnedFindings: Math.min(result.findings.length, limit),
          findings: result.findings.slice(0, limit),
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to scan path: ${message}`,
            },
          ],
        };
      }
    },
  );

  return server;
}
