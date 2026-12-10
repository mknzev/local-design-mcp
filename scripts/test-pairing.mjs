import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { FigmaWebSocketServer } from '../dist/core/websocket-server.js';

const pairing = {
  clientSecret: randomBytes(16).toString('hex'),
  serverProof: randomBytes(16).toString('hex'),
  expiresAt: Date.now() + 60_000,
  used: false
};
const server = new FigmaWebSocketServer({ port: 0, host: '127.0.0.1', pairing });
await server.start();
const url = 'ws://127.0.0.1:' + server.address().port;
const valid = ['figma-local-v1', 'pair-' + pairing.clientSecret];
const dial = (protocols, origin = 'null') =>
  new WebSocket(url, protocols, { origin, handshakeTimeout: 1500 });

async function rejectUpgrade(protocols, status, origin) {
  const socket = dial(protocols, origin);
  const [, response] = await once(socket, 'unexpected-response');
  response.resume();
  assert.equal(response.statusCode, status);
}

try {
  await rejectUpgrade([], 401);
  await rejectUpgrade(['figma-local-v1', 'pair-' + '0'.repeat(32)], 401);
  await rejectUpgrade(valid, 403, 'https://example.com');
  pairing.expiresAt = Date.now() - 1;
  await rejectUpgrade(valid, 401);
  pairing.expiresAt = Date.now() + 60_000;

  const socket = dial(valid);
  const [message] = await once(socket, 'message');
  assert.equal(socket.protocol, 'figma-local-v1');
  assert.equal(JSON.parse(message).data.pairingProof, pairing.serverProof);
  await rejectUpgrade(valid, 401);

  async function identify(socket, fileKey) {
    const connected = once(server, 'fileConnected');
    socket.send(JSON.stringify({ type: 'FILE_INFO', data: { fileKey, fileName: fileKey } }));
    await connected;
    socket.on('message', raw => {
      const { id } = JSON.parse(raw);
      if (id) socket.send(JSON.stringify({ id, result: { fileKey } }));
    });
  }

  assert.equal(server.issuePairingCode(), null);
  await identify(socket, 'file-a');
  const next = server.issuePairingCode();
  assert.ok(next);
  const [, secondCode] = next.code.split('-');
  const nextProtocols = ['figma-local-v1', 'pair-' + secondCode.slice(0, 32)];
  const second = dial(nextProtocols);
  const [secondHello] = await once(second, 'message');
  assert.equal(JSON.parse(secondHello).data.pairingProof, secondCode.slice(32));
  await identify(second, 'file-b');
  await rejectUpgrade(nextProtocols, 401);
  assert.deepEqual(server.getConnectedFiles().map(file => file.fileKey).sort(), ['file-a', 'file-b']);
  assert.deepEqual(await Promise.all([
    server.sendCommand('GET_FILE_INFO', {}, 1500, 'file-a'),
    server.sendCommand('GET_FILE_INFO', {}, 1500, 'file-b')
  ]), [{ fileKey: 'file-a' }, { fileKey: 'file-b' }]);
  second.close();
  await once(second, 'close');
  socket.close();
  await once(socket, 'close');
  await rejectUpgrade(valid, 401);
  console.log('PASS: missing, incorrect, foreign origin, expired and reused codes rejected; correct code accepted once with server proof.');
  console.log('PASS: both files connected and simultaneous commands reached their respective sockets.');
} finally {
  await server.stop();
}
