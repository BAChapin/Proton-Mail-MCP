import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import type { ErrorRequestHandler, Express } from 'express';
import { AuthStore } from './auth-store.ts';
import type { Config, HttpConfig } from './config.ts';
import type { Mailbox } from './mailbox.ts';
import { SingleUserAuth } from './oauth.ts';
import { createServer } from './server.ts';

/** Page loads and password attempts per address, per 15 minutes. */
const SIGN_IN_LIMIT = 20;

export function createHttpApp(config: Config, http: HttpConfig, mailbox: Mailbox): Express {
  const { publicUrl, loginPassword, stateFile } = http;
  const resource = new URL('/mcp', publicUrl);
  const provider = new SingleUserAuth({
    store: new AuthStore(stateFile, loginPassword),
    loginPassword,
    resource,
    access: config.access,
  });

  const app = express();
  app.disable('x-powered-by');
  // The reverse proxy is on this machine; without this every visitor would share its rate limit.
  app.set('trust proxy', 'loopback');

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: resource,
      resourceName: 'Proton Mail',
      authorizationOptions: { rateLimit: { limit: SIGN_IN_LIMIT } },
    }),
  );

  // Authentication comes first, so strangers cannot make the server parse request bodies.
  app.use(
    '/mcp',
    requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
      expectedResource: resource,
    }),
  );
  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    // Stateless: each request gets its own protocol server, and all share one Bridge connection.
    const server = createServer(config, mailbox);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all('/mcp', (_req, res) => void res.status(405).set('Allow', 'POST').end());
  app.use(hideErrors);

  return app;
}

/** Express's own handler puts stack traces in the response. The unused parameter marks an error handler. */
const hideErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) console.error(error);
  if (res.headersSent) res.destroy();
  else res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
};
