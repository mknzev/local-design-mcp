import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, watchFile } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const ORIGIN = 'http://127.0.0.1:9300';
// One id per client process (one agent session): the server keeps a pinned
// target file per id, so sessions pinning different files don't override each other.
const CLIENT_ID = randomUUID();
const IMPOSTOR = 'Port 9300 is held by a process that is not Figma MCP Desktop. Nothing was sent to it.';

// The token never goes over the wire: each request carries a one-time HMAC proof,
// and every response must prove it came from a server that knows the same token.
// A process that grabbed port 9300 first learns neither the token nor any tool call.
const proof = (token, role, challenge) =>
  createHmac('sha256', token).update(`figma-mcp-http-v1:${role}:${challenge}`).digest();
const challenge = () => `${Date.now()}.${randomBytes(16).toString('hex')}`;
const matches = (hex, expected) => {
  if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/.test(hex)) return false;
  return timingSafeEqual(Buffer.from(hex, 'hex'), expected);
};

class ImpostorError extends Error {}

async function verifyIdentity(token) {
  const c = challenge();
  const response = await fetch(`${ORIGIN}/identity?challenge=${c}`, { redirect: 'error' });
  const body = response.ok ? await response.json().catch(() => null) : null;
  if (!matches(body?.proof, proof(token, 'server', c))) throw new ImpostorError(IMPOSTOR);
}

const signedFetch = token => async (url, init = {}) => {
  const c = challenge();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `FigmaHMAC ${c}.${proof(token, 'client', c).toString('hex')}`);
  headers.set('x-figma-client', CLIENT_ID);
  const response = await fetch(url, { ...init, headers, redirect: 'error' });
  if (!matches(response.headers.get('x-figma-server-proof'), proof(token, 'server', c))) {
    await response.body?.cancel().catch(() => {});
    throw new ImpostorError(IMPOSTOR);
  }
  return response;
};

// Connect for each call so Codex can discover the tools before the user starts the app.
// The catalog is re-read when the app is updated, and the client is told the
// tool list changed, so new parameters show up without restarting the agent.
const catalogUrl = new URL('./tools.json', import.meta.url);
const readCatalog = () => JSON.parse(readFileSync(catalogUrl, 'utf8'));
let catalog = readCatalog();
const server = new Server({ name: 'Figma MCP Desktop', version: '1.0.0' }, { capabilities: { tools: { listChanged: true } } });
server.setRequestHandler(ListToolsRequestSchema, () => catalog);
watchFile(fileURLToPath(catalogUrl), { interval: 5000, persistent: false }, (cur, prev) => {
  if (!cur.mtimeMs || cur.mtimeMs === prev.mtimeMs) return;
  try {
    const next = readCatalog();
    if (JSON.stringify(next) === JSON.stringify(catalog)) return;
    catalog = next;
    server.sendToolListChanged().catch(() => {});
  } catch { /* mid-update: the next poll reads the finished file */ }
});
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const client = new Client({ name: 'figma-desktop-codex', version: '1.0.0' });
  let connected = false;
  try {
    const token = readFileSync(process.argv[2], 'utf8').trim();
    await verifyIdentity(token);
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { fetch: signedFetch(token) });
    await client.connect(transport);
    connected = true;
    try {
      return await client.callTool(params);
    } finally {
      await transport.terminateSession().catch(() => {});
    }
  } catch (error) {
    const impostor = error instanceof ImpostorError || error?.cause instanceof ImpostorError;
    return {
      isError: true,
      content: [{ type: 'text', text: impostor ? IMPOSTOR
        : connected ? String(error.message) : 'Open Figma MCP Desktop and start the server.' }]
    };
  } finally {
    await client.close();
  }
});
await server.connect(new StdioServerTransport());
