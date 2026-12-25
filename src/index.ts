#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.ts';
import { Mailbox } from './mailbox.ts';
import { createServer } from './server.ts';

// stdout carries the MCP protocol, so diagnostics must go to stderr.
try {
  const config = loadConfig();
  const mailbox = new Mailbox(config);
  const server = createServer(config, mailbox);

  const shutdown = async () => {
    await mailbox.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);

  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
