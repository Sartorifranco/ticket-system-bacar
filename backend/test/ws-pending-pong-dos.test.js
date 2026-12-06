'use strict';

/**
 * Spec for the automatic-Pong queue on the public Socket.IO server.
 *
 * A network client that never authenticates can open the WebSocket, stop
 * reading, and send Ping frames. ws answers each Ping with a Pong and, before
 * 8.23.0, does not cap how many of those Pongs wait on a socket that is not
 * draining. The queue is process memory shared by every user.
 *
 * These tests fail while that queue is unbounded. They pass once a peer cannot
 * grow it without a limit: either the connection is torn down at the default
 * pending-Pong cap, or automatic Pongs are not generated at all.
 */

const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { after, before, test } = require('node:test');
const WebSocket = require('ws');

const PING_PAYLOAD = Buffer.alloc(125, 0x61);
// One server Pong is a 2-byte header plus at most 125 bytes of payload.
const MAX_PONG_FRAME_BYTES = 2 + PING_PAYLOAD.length;
// ws 8.23.0 defaults maxPendingAutoPongs to 60 and then destroys the socket.
const DEFAULT_PENDING_PONG_CAP = 60;
// Headroom for the engine.io open packet and the Socket.IO connect ack that
// may still be sitting in the same write buffer. Far below an uncapped flood.
const MAX_QUEUED_BYTES =
  DEFAULT_PENDING_PONG_CAP * MAX_PONG_FRAME_BYTES + 64 * 1024;

const servers = [];

function installDbStub() {
  const dbPath = require.resolve('../src/config/db');
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      getConnection() {
        return new Promise(() => {});
      },
      query() {
        return new Promise(() => {});
      },
      execute() {
        return new Promise(() => {});
      },
    },
  };
}

function installServerObserver() {
  const socketIo = require('socket.io');
  const OriginalServer = socketIo.Server;
  class ObservingServer extends OriginalServer {
    constructor(...args) {
      super(...args);
      servers.push(this);
    }
  }
  require.cache[require.resolve('socket.io')].exports.Server = ObservingServer;
}

function listenOnLoopback() {
  const original = http.Server.prototype.listen;
  http.Server.prototype.listen = function listen(port, host, backlog, callback) {
    const userCallback = [port, host, backlog, callback].find(
      (arg) => typeof arg === 'function'
    );
    return original.call(this, 0, '127.0.0.1', () => {
      if (userCallback) userCallback();
    });
  };
  return () => {
    http.Server.prototype.listen = original;
  };
}

let httpServer;
let io;

before(async () => {
  installDbStub();
  installServerObserver();
  const restoreListen = listenOnLoopback();
  require('../src/app');
  restoreListen();

  io = servers[0];
  assert.ok(io, 'backend/src/app.js did not start a socket.io Server');
  httpServer = io.httpServer;
  assert.ok(httpServer, 'socket.io Server has no HTTP server');
  if (!httpServer.listening) {
    await new Promise((resolve, reject) => {
      httpServer.once('listening', resolve);
      httpServer.once('error', reject);
    });
  }
});

after(() => {
  if (io) io.close();
  if (httpServer) httpServer.close();
});

function openUnauthenticatedSocket() {
  const { port } = httpServer.address();
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`
  );
  ws.on('error', () => {});
  return ws;
}

function onceMessage(ws, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timed out waiting for a websocket message'));
    }, 3000);
    const onMessage = (data) => {
      if (!predicate(data)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(data);
    };
    ws.on('message', onMessage);
  });
}

/**
 * Drive the product server the way an outside client does: engine.io
 * WebSocket handshake, then a Socket.IO CONNECT with no credentials.
 * Returns the server-side ws socket that will generate automatic Pongs.
 */
async function connectWithoutCredentials() {
  const ws = openUnauthenticatedSocket();
  const openPacket = await onceMessage(ws, (data) =>
    data.toString().startsWith('0')
  );
  const open = JSON.parse(openPacket.toString().slice(1));
  assert.equal(typeof open.sid, 'string');

  const connected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timed out waiting for the socket.io connection'));
    }, 3000);
    io.once('connection', (socket) => {
      clearTimeout(timer);
      resolve(socket);
    });
  });

  // Engine.IO message packet carrying a Socket.IO CONNECT and no auth payload.
  ws.send('40');
  const socket = await connected;
  assert.equal(
    socket.handshake.auth == null ? undefined : socket.handshake.auth.token,
    undefined
  );
  assert.equal(socket.conn.transport.name, 'websocket');

  const serverWs = socket.conn.transport.socket;
  assert.equal(serverWs.readyState, WebSocket.OPEN);
  return { ws, socket, serverWs };
}

/**
 * Send WebSocket Pings while refusing to read. Samples the server write
 * queue. Stops when the peer is gone, the queue passes the cap, or the
 * deadline expires.
 */
function floodPings(ws, serverWs) {
  ws.pause();

  let sent = 0;
  let maxBuffered = 0;
  let settled = false;

  return new Promise((resolve) => {
    const deadline = setTimeout(finish, 5000);

    function sample() {
      if (serverWs.readyState === WebSocket.CLOSED) return;
      const buffered = serverWs.bufferedAmount;
      if (buffered > maxBuffered) maxBuffered = buffered;
    }

    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      sample();
      resolve({
        sent,
        maxBuffered,
        serverState: serverWs.readyState,
        clientState: ws.readyState,
      });
    }

    serverWs.on('close', finish);
    ws.on('close', finish);

    const ping = (err) => {
      if (settled || err) return;
      if (
        ws.readyState !== WebSocket.OPEN ||
        serverWs.readyState !== WebSocket.OPEN
      ) {
        finish();
        return;
      }
      sample();
      if (maxBuffered > MAX_QUEUED_BYTES) {
        finish();
        return;
      }
      sent += 1;
      // Answer engine.io heartbeats without reading, so a ping timeout cannot
      // hide an unbounded Pong queue. "3" is an engine.io Pong packet.
      if (sent % 500 === 0) ws.send('3');
      ws.ping(PING_PAYLOAD, ping);
    };

    ping();
  });
}

test('an unauthenticated peer cannot queue unbounded automatic Pongs', async () => {
  const { ws, serverWs } = await connectWithoutCredentials();
  try {
    const result = await floodPings(ws, serverWs);
    assert.ok(
      result.sent > DEFAULT_PENDING_PONG_CAP,
      `only sent ${result.sent} pings; the peer never reached the default cap`
    );
    assert.ok(
      result.maxBuffered <= MAX_QUEUED_BYTES,
      `queued ${result.maxBuffered} bytes of automatic Pongs after ${result.sent} unread Pings (cap is ${MAX_QUEUED_BYTES})`
    );
  } finally {
    if (ws.readyState === WebSocket.OPEN) ws.terminate();
  }
});

test('ordinary Pings from a peer that reads do not fill the write queue', async () => {
  const { ws, serverWs } = await connectWithoutCredentials();
  try {
    let maxBuffered = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve, reject) => {
        ws.ping(PING_PAYLOAD, (err) => (err ? reject(err) : resolve()));
      });
      if (serverWs.bufferedAmount > maxBuffered) {
        maxBuffered = serverWs.bufferedAmount;
      }
    }
    assert.equal(serverWs.readyState, WebSocket.OPEN);
    assert.equal(ws.readyState, WebSocket.OPEN);
    assert.ok(maxBuffered <= MAX_QUEUED_BYTES);
  } finally {
    if (ws.readyState === WebSocket.OPEN) ws.terminate();
  }
});
