/**
 * Spec for the uncaught ECONNRESET crash in engine.io 6.6.4's HTTP upgrade
 * handler (fixed in 6.6.12).
 *
 * backend/src/app.js attaches Socket.IO with `new Server(http.createServer(app))`
 * and listens with no authentication on the upgrade handler. Engine.IO then
 * installs the only 'upgrade' listener. For any URL that is not the Engine.IO
 * path (`/socket.io/`), that listener waits `destroyUpgradeTimeout` (1000ms)
 * before attaching a socket 'error' listener. Node removes its own socket
 * error listener before emitting 'upgrade', so a TCP RST in that window
 * becomes an uncaught 'error' event and crashes the process.
 *
 * app.js also loads the database pool, which calls process.exit(1) when MySQL
 * is absent. This harness performs the same HTTP server and Socket.IO
 * attachment as app.js (createServer, Server constructor, cors options,
 * listen) without that pool, then sends the upgrade the handler actually
 * receives.
 *
 * These tests fail while engine.io 6.6.4 is installed and pass once the
 * process stays up (engine.io >= 6.6.12, or an equivalent listener installed
 * before the client can reset the socket).
 */
'use strict';

const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const HARNESS = 'UPGRADE_CRASH_HARNESS';
const BACKEND_ROOT = path.join(__dirname, '..');

if (process.env[HARNESS] === '1') {
  startHarness();
} else {
  defineTests();
}

function startHarness() {
  const express = require('express');
  const { Server } = require('socket.io');

  const app = express();
  const server = http.createServer(app);
  // Same attachment as backend/src/app.js. destroyUpgrade is left at its
  // default so the engine.io timeout path is the one under test.
  const io = new Server(server, {
    cors: {
      origin: process.env.FRONTEND_URL || 'http://localhost:3000',
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });
  io.on('connection', () => {});

  app.get('/', (req, res) => {
    res.send('API is running...');
  });

  server.listen(0, '127.0.0.1', () => {
    process.stdout.write(`listening ${server.address().port}\n`);
  });
}

function defineTests() {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');

  // Client aborts after the server has emitted 'upgrade' (Node has already
  // removed socketOnError) and before engine.io's 1000ms destroy timeout
  // installs its error listener.
  const RESET_AFTER_MS = 200;
  // Past the default destroyUpgradeTimeout, so a listener that is still
  // installed only inside that timer cannot hide the crash.
  const SURVIVE_MS = 1600;

  test('TCP RST of an upgrade to / does not crash the process', async () => {
    await assertUpgradeSurvives(assert, '/');
  });

  test('TCP RST of an upgrade to /api/tickets does not crash the process', async () => {
    await assertUpgradeSurvives(assert, '/api/tickets');
  });

  test('TCP RST of an upgrade to /socket.io without the Engine.IO slash does not crash the process', async () => {
    // _computePath() yields "/socket.io/" (trailing slash). "/socket.io"
    // fails that prefix check and uses the same non-Engine.IO branch.
    await assertUpgradeSurvives(assert, '/socket.io');
  });

  test('TCP RST of an Engine.IO websocket upgrade does not crash the process', async () => {
    await assertUpgradeSurvives(assert, '/socket.io/?EIO=4&transport=websocket');
  });

  async function assertUpgradeSurvives(assert, requestTarget) {
    const server = await launchHarness();
    try {
      await resetUpgrade(server.port, requestTarget, RESET_AFTER_MS);
      const outcome = await server.waitForCrashOr(SURVIVE_MS);
      assert.equal(
        outcome.alive,
        true,
        `process exited ${outcome.exitCode} after upgrading ${requestTarget}: ${outcome.stderr}`
      );
      assert.equal(
        /ECONNRESET/.test(outcome.stderr),
        false,
        `uncaught ECONNRESET after upgrading ${requestTarget}: ${outcome.stderr}`
      );

      const body = await httpGet(server.port, '/');
      assert.equal(body, 'API is running...');
    } finally {
      await server.stop();
    }
  }
}

function launchHarness() {
  const child = spawn(process.execPath, [__filename], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, [HARNESS]: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let exitCode = null;
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  child.on('exit', (code) => {
    exitCode = code;
  });

  return new Promise((resolve, reject) => {
    const started = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`harness did not listen\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 5000);

    const poll = setInterval(() => {
      const match = stdout.match(/listening (\d+)/);
      if (!match) {
        if (exitCode !== null) {
          clearInterval(poll);
          clearTimeout(started);
          reject(new Error(`harness exited ${exitCode} before listen: ${stderr}`));
        }
        return;
      }
      clearInterval(poll);
      clearTimeout(started);
      resolve({
        port: Number(match[1]),
        waitForCrashOr(ms) {
          return new Promise((done) => {
            const timer = setTimeout(() => {
              done({
                alive: exitCode === null,
                exitCode,
                stderr,
              });
            }, ms);
            child.on('exit', (code) => {
              clearTimeout(timer);
              done({ alive: false, exitCode: code, stderr });
            });
          });
        },
        stop() {
          if (exitCode !== null) {
            return Promise.resolve();
          }
          return new Promise((done) => {
            child.once('exit', () => done());
            child.kill('SIGKILL');
          });
        },
      });
    }, 15);
  });
}

function resetUpgrade(port, requestTarget, delayMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${requestTarget} HTTP/1.1\r\n` +
          'Host: 127.0.0.1\r\n' +
          'Connection: Upgrade\r\n' +
          'Upgrade: websocket\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
          'Sec-WebSocket-Version: 13\r\n' +
          '\r\n'
      );
      setTimeout(() => {
        // RST, not a clean FIN. A FIN does not emit ECONNRESET.
        socket.resetAndDestroy();
      }, delayMs);
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve());
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error(`client timed out upgrading ${requestTarget}`));
    });
  });
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    req.on('error', reject);
  });
}
