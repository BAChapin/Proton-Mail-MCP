#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.ts';
import { createHttpApp } from './http.ts';
import { Mailbox } from './mailbox.ts';
import { createServer } from './server.ts';

// In stdio mode stdout carries the MCP protocol, so all diagnostics go to stderr.
try {
  const config = loadConfig();
  const { http } = config;
  const mailbox = new Mailbox(config);

  const shutdown = async () => {
    await mailbox.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (http) {
    // Loopback only: this port is plain HTTP and must be reached through the TLS proxy.
    const listener = createHttpApp(config, http, mailbox).listen(http.port, '127.0.0.1', (error) => {
      if (error) fail(error);
      console.error(`Serving ${new URL('/mcp', http.publicUrl)} from 127.0.0.1:${http.port} (access: ${config.access})`);
    });
    listener.on('error', fail);
  } else {
    process.stdin.on('end', shutdown);
    await createServer(config, mailbox).connect(new StdioServerTransport());
  }
} catch (error) {
  fail(error);
}

function fail(error: unknown): never {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
