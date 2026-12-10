import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'figma-local-pairing-check', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/local.js', import.meta.url)), '--local-pairing'],
  env: { FIGMA_ACCESS_TOKEN: '' },
  stderr: 'inherit'
});
const abort = new AbortController();
client.onclose = () => abort.abort();
process.once('SIGINT', () => abort.abort());
process.once('SIGTERM', () => abort.abort());

try {
  await client.connect(transport);
  const deadline = Date.now() + 5 * 60_000;
  while (!abort.signal.aborted && Date.now() < deadline) {
    const result = await client.callTool({ name: 'figma_get_status', arguments: { probe: false } });
    const status = JSON.parse(result.content[0].text);
    if (!status.transport.websocket.serverRunning) throw new Error('The local bridge could not open a port.');
    if (status.transport.websocket.available) {
      console.log('Paired file:', status.currentFileName);
      console.log('The local bridge is running. Press Ctrl+C to stop.');
      if (!abort.signal.aborted) await once(abort.signal, 'abort');
      break;
    }
    await delay(1000, undefined, { signal: abort.signal });
  }
  if (!abort.signal.aborted) process.exitCode = 1;
} catch (error) {
  if (!abort.signal.aborted) throw error;
} finally {
  await client.close();
}
