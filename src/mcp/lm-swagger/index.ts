#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { dispatchTool, tools } from "./core/index.js";
import { server } from "./server-instance.js";

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools,
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const result = await dispatchTool(request);
  if (result) return result;
  throw new McpError(
    ErrorCode.MethodNotFound,
    `未知的工具: ${request.params.name}`,
  );
});

server.onerror = (error) => {
  console.error('[MCP Error]', error);
};

process.on('SIGINT', async () => {
  await server.close();
  process.exit(0);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await server.sendLoggingMessage({
    level: "info",
    logger: "lm-swagger",
    data: "LM MCP Server v2.0 已通过 stdio 启动",
  });
}

export async function startSwaggerMcp(): Promise<void> {
  await main();
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  main().catch(console.error);
}
