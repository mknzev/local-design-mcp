import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const bridge = new Client({ name: 'figma-chatgpt-bridge', version: '1.0.0' });
const server = new McpServer({ name: 'Figma diagnostics', version: '1.0.0' });

async function read(name, args = {}) {
  const response = await bridge.callTool({ name, arguments: args });
  return JSON.parse(response.content[0].text);
}

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

server.registerTool('figma_get_status', {
  description: 'Check whether the local Figma bridge is listening and whether a Figma file is connected.',
  annotations: { readOnlyHint: true, openWorldHint: false }
}, async () => {
  const status = await read('figma_get_status');
  return result({
    listening: status.transport.websocket.serverRunning,
    connected: status.transport.websocket.available
  });
});

server.registerTool('figma_list_open_files', {
  description: 'List the names and current pages of Figma files connected to this bridge.',
  annotations: { readOnlyHint: true, openWorldHint: false }
}, async () => {
  const { files } = await read('figma_list_open_files');
  return result({ files: files.map(({ fileName, currentPage }) => ({ fileName, currentPage })) });
});

const transport = new StdioServerTransport();
transport.onclose = () => void bridge.close();
process.stdin.once('end', () => void bridge.close());
const upstream = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/local.js', import.meta.url)), '--local-pairing'],
  env: { FIGMA_ACCESS_TOKEN: '', FIGMA_PAIRING_IN_MCP: '0' },
  stderr: 'pipe'
});
const privateDir = mkdtempSync(join(tmpdir(), 'figma-tunnel-'));
process.once('exit', () => rmSync(privateDir, { recursive: true, force: true }));
createInterface({ input: upstream.stderr }).on('line', line => {
  const code = /minutes\): (\d+-[a-f0-9]{64})$/.exec(line)?.[1];
  if (!code) return;
  const path = join(privateDir, 'pairing-code');
  writeFileSync(path, code + '\n', { mode: 0o600 });
  console.error('Figma pairing code file:', path);
});
await bridge.connect(upstream);
await server.connect(transport);
