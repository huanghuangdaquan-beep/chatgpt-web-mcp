#!/usr/bin/env node
// stdio MCP entry point.  The full tool surface now lives in src/server.js so
// the same tools can also be served over the hardened HTTP transport
// (src/mcp-http.js).

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ChatGPTBrowser } from "./browser.js";
import { createMcpServer } from "./server.js";

const browser = new ChatGPTBrowser();
const server = createMcpServer({ browser });

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Disconnect Playwright only. The dedicated Chrome is intentionally kept
  // alive so the next MCP process can reuse its page and signed-in session.
  await browser.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
server.server.onclose = shutdown;
console.error("chatgpt-web-mcp ready");