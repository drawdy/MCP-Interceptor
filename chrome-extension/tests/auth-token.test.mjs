import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const directory = await mkdtemp(join(tmpdir(), 'mcp-auth-'));
after(() => rm(directory, { recursive: true, force: true }));

const alias = {
  '@extension/storage': fileURLToPath(new URL('../../packages/storage/index.mts', import.meta.url)),
};

const authOutfile = join(directory, 'auth.mjs');
await build({
  entryPoints: [fileURLToPath(new URL('../src/mcpclient/utils/auth.ts', import.meta.url))],
  alias,
  outfile: authOutfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  define: { 'import.meta.env': '{"PROD":true,"DEV":false}' },
});
const { normalizeAuthToken, buildAuthHeaders, sanitizePluginConfigForLogging } = await import(
  pathToFileURL(authOutfile).href
);

const clientOutfile = join(directory, 'client.mjs');
await build({
  entryPoints: [fileURLToPath(new URL('../src/mcpclient/core/McpClient.ts', import.meta.url))],
  alias,
  outfile: clientOutfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  define: { 'import.meta.env': '{"PROD":true,"DEV":false}' },
});
const { McpClient } = await import(pathToFileURL(clientOutfile).href);

const backgroundBundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/background/index.ts', import.meta.url))],
  alias,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  write: false,
  define: { 'import.meta.env': '{"PROD":true,"DEV":false}', 'process.env': '{}' },
});

function createEchoServer() {
  const server = new Server({ name: 'auth-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echo text',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, request => ({
    content: [{ type: 'text', text: String(request.params.arguments?.text ?? 'ok') }],
  }));
  return server;
}

test('normalizeAuthToken and buildAuthHeaders handle empty, Bearer-prefixed, and custom headers', () => {
  assert.equal(normalizeAuthToken(undefined), '');
  assert.equal(normalizeAuthToken(null), '');
  assert.equal(normalizeAuthToken('   '), '');
  assert.equal(normalizeAuthToken('  secret-123  '), 'secret-123');
  assert.equal(normalizeAuthToken('Bearer secret-123'), 'secret-123');
  assert.equal(normalizeAuthToken('  bearer   secret-123  '), 'secret-123');

  assert.equal(buildAuthHeaders(''), undefined);
  assert.deepEqual(buildAuthHeaders('secret-123'), { Authorization: 'Bearer secret-123' });
  assert.deepEqual(
    buildAuthHeaders('Bearer new-token', {
      authorization: 'Bearer old-token',
      'X-Custom': 'yes',
    }),
    {
      'X-Custom': 'yes',
      Authorization: 'Bearer new-token',
    },
  );
  assert.deepEqual(buildAuthHeaders('', { 'X-Custom': 'yes' }), { 'X-Custom': 'yes' });

  const sanitized = sanitizePluginConfigForLogging({
    authToken: 'secret-123',
    headers: { authorization: 'Bearer secret-123', 'X-Trace': '1' },
    keepAlive: true,
  });
  assert.equal(sanitized.authToken, undefined);
  assert.equal(sanitized.hasAuthToken, true);
  assert.equal(sanitized.headers.authorization, '[REDACTED]');
  assert.equal(sanitized.headers['X-Trace'], '1');
});

test('SSEPlugin sends Bearer auth on GET/POST, handles 401, rotates and clears tokens', async t => {
  let expectedToken = 'sse-secret-1';
  const seenAuthHeaders = [];
  const transports = new Map();
  const servers = new Set();

  const httpServer = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization || '';
    seenAuthHeaders.push({ method: req.method, path: req.url, authHeader });

    if (expectedToken && authHeader !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'text/plain' });
      res.end('unauthorized');
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      const transport = new SSEServerTransport('/message', res);
      transports.set(transport.sessionId, transport);
      const mcpServer = createEchoServer();
      servers.add(mcpServer);
      res.on('close', () => {
        transports.delete(transport.sessionId);
        void mcpServer.close();
      });
      await mcpServer.connect(transport);
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/message') {
      const sessionId = reqUrl.searchParams.get('sessionId') || '';
      const transport = transports.get(sessionId);
      if (!transport) {
        res.writeHead(404).end('session not found');
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }

    res.writeHead(404).end('not found');
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const endpoint = `http://127.0.0.1:${port}/sse`;

  const client = new McpClient({ global: { healthCheckInterval: 0 } });
  await client.initialize();

  t.after(async () => {
    await client.disconnect();
    for (const s of servers) {
      await s.close().catch(() => {});
    }
    httpServer.closeAllConnections?.();
    await new Promise(resolve => httpServer.close(resolve));
  });

  // Missing token fails with 401
  await assert.rejects(
    client.connect({ uri: endpoint, type: 'sse', config: { authToken: '' } }),
    /401|Authentication/i,
  );

  // Wrong token fails with 401
  await assert.rejects(
    client.connect({ uri: endpoint, type: 'sse', config: { authToken: 'wrong' } }),
    /401|Authentication/i,
  );

  // Valid token connects and passes auth on both GET /sse and POST /message
  await client.connect({ uri: endpoint, type: 'sse', config: { authToken: 'Bearer sse-secret-1' } });
  const primitives = await client.getPrimitives(true);
  assert.equal(primitives.tools[0].name, 'echo');
  const res = await client.callTool('echo', { text: 'sse-ok' });
  assert.equal(res.content[0].text, 'sse-ok');

  const getAuth = seenAuthHeaders.filter(x => x.method === 'GET' && x.authHeader === 'Bearer sse-secret-1');
  const postAuth = seenAuthHeaders.filter(x => x.method === 'POST' && x.authHeader === 'Bearer sse-secret-1');
  assert.ok(getAuth.length >= 1);
  assert.ok(postAuth.length >= 1);

  // Rotate token and reconnect with updated config
  expectedToken = 'sse-secret-2';
  await client.connect({ uri: endpoint, type: 'sse', config: { authToken: 'sse-secret-2' } });
  const res2 = await client.callTool('echo', { text: 'sse-rotated' });
  assert.equal(res2.content[0].text, 'sse-rotated');

  // Clear token against unauthenticated server: Authorization header must not be sent
  expectedToken = '';
  seenAuthHeaders.length = 0;
  await client.connect({ uri: endpoint, type: 'sse', config: { authToken: '' } });
  const res3 = await client.callTool('echo', { text: 'sse-open' });
  assert.equal(res3.content[0].text, 'sse-open');
  assert.ok(seenAuthHeaders.every(x => x.authHeader === ''));
});

test('StreamableHttpPlugin sends Bearer auth, handles 401, rotates and clears tokens', async t => {
  let expectedToken = 'http-secret-1';
  const seenAuthHeaders = [];
  const sessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    const authHeader = req.headers.authorization || '';
    seenAuthHeaders.push({ method: req.method, authHeader });

    if (expectedToken && authHeader !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'text/plain' });
      res.end('unauthorized');
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/mcp') {
      res.writeHead(404).end('not found');
      return;
    }

    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string' && sessions.has(sessionId)) {
      await sessions.get(sessionId).transport.handleRequest(req, res);
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sid => {
        sessions.set(sid, { transport, server: mcpServer });
      },
    });
    const mcpServer = createEchoServer();
    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
      void mcpServer.close();
    };
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const endpoint = `http://127.0.0.1:${port}/mcp`;

  const client = new McpClient({ global: { healthCheckInterval: 0 } });
  await client.initialize();

  t.after(async () => {
    await client.disconnect();
    for (const entry of sessions.values()) {
      await entry.server.close().catch(() => {});
    }
    httpServer.closeAllConnections?.();
    await new Promise(resolve => httpServer.close(resolve));
  });

  // Missing / wrong token fails with 401
  await assert.rejects(
    client.connect({ uri: endpoint, type: 'streamable-http', config: { authToken: '' } }),
    err => err?.code === 401 || /401|unauthorized|Authentication/i.test(String(err?.message ?? err)),
  );
  await assert.rejects(
    client.connect({ uri: endpoint, type: 'streamable-http', config: { authToken: 'bad' } }),
    err => err?.code === 401 || /401|unauthorized|Authentication/i.test(String(err?.message ?? err)),
  );

  // Valid token works
  await client.connect({ uri: endpoint, type: 'streamable-http', config: { authToken: 'http-secret-1' } });
  const primitives = await client.getPrimitives(true);
  assert.equal(primitives.tools[0].name, 'echo');
  const res = await client.callTool('echo', { text: 'http-ok' });
  assert.equal(res.content[0].text, 'http-ok');

  // Rotate token and reconnect
  expectedToken = 'http-secret-2';
  await client.connect({ uri: endpoint, type: 'streamable-http', config: { authToken: 'Bearer http-secret-2' } });
  const res2 = await client.callTool('echo', { text: 'http-rotated' });
  assert.equal(res2.content[0].text, 'http-rotated');

  // Clear token against open server
  expectedToken = '';
  seenAuthHeaders.length = 0;
  await client.connect({ uri: endpoint, type: 'streamable-http', config: { authToken: '' } });
  const res3 = await client.callTool('echo', { text: 'http-open' });
  assert.equal(res3.content[0].text, 'http-open');
  assert.ok(seenAuthHeaders.every(x => x.authHeader === ''));
});

test('background stores mcpAuthToken without leaking raw token in config responses or broadcasts', async () => {
  let onMessage;
  const storageState = {
    mcpServerUrl: 'http://localhost:3006/sse',
    mcpConnectionType: 'sse',
    mcpAuthToken: 'initial-token',
    privacyConsentGranted: true,
    privacyConsentVersion: '2026-11-06',
    privacyConsentTimestamp: 1,
  };
  const broadcasts = [];
  const listener = { addListener() {} };

  const context = {
    URL,
    Event,
    EventTarget,
    TransformStream,
    ReadableStream,
    WritableStream,
    Headers,
    Request,
    Response,
    crypto,
    AbortController,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    addEventListener() {},
    fetch: () => {
      throw new Error('Unexpected network request');
    },
    chrome: {
      runtime: {
        id: 'auth-bg-test',
        onInstalled: listener,
        onStartup: listener,
        onMessage: {
          addListener(callback) {
            onMessage = callback;
          },
        },
      },
      storage: {
        onChanged: listener,
        local: {
          onChanged: listener,
          get: async keys => {
            if (!keys) return { ...storageState };
            const out = {};
            for (const key of keys) {
              if (key in storageState) {
                out[key] = storageState[key];
              }
            }
            return out;
          },
          set: async patch => {
            Object.assign(storageState, patch);
          },
        },
      },
      permissions: { contains: async () => false, onRemoved: listener },
      tabs: {
        query: (_query, callback) => callback([{ id: 1 }]),
        sendMessage: async (_tabId, msg) => {
          broadcasts.push(msg);
        },
      },
    },
  };
  context.self = context;
  runInNewContext(backgroundBundle.outputFiles[0].text, context, {
    contextCodeGeneration: { strings: false, wasm: false },
  });

  // 1. mcp:get-server-config exposes hasAuthToken: true and never raw authToken
  const getResp = await new Promise(resolve => onMessage({ type: 'mcp:get-server-config', payload: {} }, {}, resolve));
  assert.equal(getResp.success, true);
  assert.equal(getResp.payload.uri, 'http://localhost:3006/sse');
  assert.equal(getResp.payload.hasAuthToken, true);
  assert.equal('authToken' in getResp.payload, false);

  // 2. mcp:update-server-config with Bearer-prefixed token normalizes & persists without broadcasting secret
  broadcasts.length = 0;
  const updResp = await new Promise(resolve =>
    onMessage(
      {
        type: 'mcp:update-server-config',
        payload: {
          config: {
            uri: 'http://localhost:3006/mcp',
            connectionType: 'streamable-http',
            authToken: 'Bearer rotated-secret',
          },
        },
      },
      {},
      resolve,
    ),
  );
  assert.equal(updResp.success, true);
  assert.equal(storageState.mcpAuthToken, 'rotated-secret');
  const configBroadcast = broadcasts.find(b => b.type === 'mcp:server-config-updated');
  assert.ok(configBroadcast);
  assert.equal(configBroadcast.payload.config.hasAuthToken, true);
  assert.equal('authToken' in configBroadcast.payload.config, false);

  // 3. Omitting authToken preserves existing stored token
  await new Promise(resolve =>
    onMessage(
      {
        type: 'mcp:update-server-config',
        payload: { config: { uri: 'http://localhost:3006/mcp', connectionType: 'streamable-http' } },
      },
      {},
      resolve,
    ),
  );
  assert.equal(storageState.mcpAuthToken, 'rotated-secret');

  // 4. Empty authToken clears stored token
  broadcasts.length = 0;
  await new Promise(resolve =>
    onMessage(
      {
        type: 'mcp:update-server-config',
        payload: { config: { uri: 'http://localhost:3006/mcp', connectionType: 'streamable-http', authToken: '' } },
      },
      {},
      resolve,
    ),
  );
  assert.equal(storageState.mcpAuthToken, '');
  const clearedBroadcast = broadcasts.find(b => b.type === 'mcp:server-config-updated');
  assert.ok(clearedBroadcast);
  assert.equal(clearedBroadcast.payload.config.hasAuthToken, false);
});
