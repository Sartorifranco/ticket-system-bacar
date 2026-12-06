'use strict';

/**
 * Spec for the Engine.IO polling POST chunk buffer.
 *
 * backend/src/app.js attaches socket.io with the default transports, so HTTP
 * long-polling is on, and the connection handler does not drop a client that
 * never presents a token. engine.io 6.6.4 (locked under socket.io 4.8.1)
 * concatenates every polling POST chunk until maxHttpBufferSize. 6.6.13
 * rejects the request with 413 once more than maxBufferedChunks (10000) chunks
 * have been buffered, and it does so before the body ends.
 *
 * These tests fail on 6.6.4 and pass once that limit is enforced.
 * The uWebSockets transport is not started by this server, so it is not covered.
 *
 * Run from backend/:
 *   npm ci
 *   node --test --experimental-test-isolation=none --test-force-exit --test-timeout=20000 test/engineio-polling-chunk-limit.test.js
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const Module = require('node:module');

const MAX_BUFFERED_CHUNKS = 10000;
const servers = [];

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (request === 'mysql2/promise') {
        return {
            createPool() {
                return {
                    getConnection() {
                        return Promise.resolve({ release() {} });
                    },
                    query() {
                        return Promise.resolve([[], []]);
                    },
                    execute() {
                        return Promise.resolve([[], []]);
                    },
                    end() {
                        return Promise.resolve();
                    },
                };
            },
        };
    }
    if (request === 'socket.io') {
        const exported = originalLoad.apply(this, arguments);
        const OriginalServer = exported.Server;
        function RememberingServer(...args) {
            const io = new OriginalServer(...args);
            servers.push(io);
            return io;
        }
        RememberingServer.prototype = OriginalServer.prototype;
        Object.assign(RememberingServer, OriginalServer);
        exported.Server = RememberingServer;
        return exported;
    }
    return originalLoad.apply(this, arguments);
};

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

function parseResponse(raw, timedOut) {
    const text = raw.toString('utf8');
    const line = text.split('\r\n')[0] || '';
    const match = line.match(/^HTTP\/1\.[01] (\d+)/);
    const headerEnd = text.indexOf('\r\n\r\n');
    const body = headerEnd === -1 ? '' : text.slice(headerEnd + 4);
    return {
        status: match ? Number(match[1]) : null,
        line,
        body,
        timedOut,
    };
}

function encodeChunks(chunks, finish) {
    const frames = chunks.map((chunk) => {
        const payload = Buffer.from(chunk);
        return Buffer.concat([
            Buffer.from(`${payload.length.toString(16)}\r\n`),
            payload,
            Buffer.from('\r\n'),
        ]);
    });
    if (finish) {
        frames.push(Buffer.from('0\r\n\r\n'));
    }
    return Buffer.concat(frames);
}

function httpExchange({ port, method, requestPath, chunks, finish, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        const received = [];
        let settled = false;
        const resolveOnHeaders = method === 'POST' && finish === false;

        const finishOnce = (timedOut) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolve(parseResponse(received.length ? Buffer.concat(received) : Buffer.alloc(0), timedOut));
        };

        const timer = setTimeout(() => finishOnce(true), timeoutMs);

        socket.once('error', (error) => {
            if (settled) {
                return;
            }
            if (received.length > 0) {
                finishOnce(false);
                return;
            }
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        socket.on('data', (chunk) => {
            received.push(chunk);
            if (!resolveOnHeaders) {
                return;
            }
            const text = Buffer.concat(received).toString('utf8');
            if (text.includes('\r\n\r\n')) {
                finishOnce(false);
            }
        });
        socket.on('end', () => finishOnce(false));

        socket.on('connect', () => {
            let head = `${method} ${requestPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n`;
            if (method === 'POST') {
                head += 'Content-Type: text/plain;charset=UTF-8\r\nTransfer-Encoding: chunked\r\n\r\n';
                socket.write(head);
                socket.write(encodeChunks(chunks, finish));
                return;
            }
            head += '\r\n';
            socket.write(head);
        });
    });
}

let port;

test.before(async () => {
    port = await freePort();
    process.env.PORT = String(port);
    process.env.NODE_ENV = 'test';
    require(path.join(__dirname, '../src/app.js'));
    await new Promise((resolve, reject) => {
        const started = http.get(
            { host: '127.0.0.1', port, path: '/' },
            (response) => {
                response.resume();
                resolve();
            }
        );
        started.once('error', reject);
    });
});

after(() => {
    for (const io of servers) {
        io.close();
    }
    for (const handle of process._getActiveHandles()) {
        const name = handle && handle.constructor && handle.constructor.name;
        if (name === 'Server') {
            if (typeof handle.closeAllConnections === 'function') {
                handle.closeAllConnections();
            }
            handle.close();
        } else if (name === 'Socket' && typeof handle.destroy === 'function') {
            handle.destroy();
        } else if (name === 'Timeout' || name === 'Immediate') {
            clearTimeout(handle);
        }
    }
});

function sessionPath(sid, jsonp) {
    const jsonpQuery = jsonp ? '&j=1' : '';
    if (!sid) {
        return `/socket.io/?EIO=4&transport=polling${jsonpQuery}`;
    }
    return `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}${jsonpQuery}`;
}

function sessionIdFrom(body) {
    const match = body.match(/"sid\\?":\\?"([A-Za-z0-9_-]+)/);
    return match ? match[1] : null;
}

async function openSession(jsonp) {
    const response = await httpExchange({
        port,
        method: 'GET',
        requestPath: sessionPath(null, jsonp),
        finish: true,
        timeoutMs: 5000,
    });
    assert.equal(response.status, 200, `handshake failed: ${response.line}`);
    const sid = sessionIdFrom(response.body);
    assert.ok(sid, 'handshake did not return a session id');
    return sid;
}

describe('engine.io polling chunk limit', { concurrency: 1 }, () => {
    test('unauthenticated polling handshake stays usable without a token', async () => {
        const sid = await openSession(false);
        const response = await httpExchange({
            port,
            method: 'POST',
            requestPath: sessionPath(sid, false),
            chunks: ['3'],
            finish: true,
            timeoutMs: 5000,
        });
        assert.equal(response.status, 200);
        assert.equal(response.body, 'ok');
    });

    test('a single polling chunk under the byte limit is accepted', async () => {
        const sid = await openSession(false);
        const response = await httpExchange({
            port,
            method: 'POST',
            requestPath: sessionPath(sid, false),
            chunks: ['3'.repeat(MAX_BUFFERED_CHUNKS + 1)],
            finish: true,
            timeoutMs: 5000,
        });
        assert.equal(response.status, 200);
        assert.equal(response.body, 'ok');
    });

    async function assertTooManyChunksRejected(jsonp) {
        const sid = await openSession(jsonp);
        const response = await httpExchange({
            port,
            method: 'POST',
            requestPath: sessionPath(sid, jsonp),
            chunks: new Array(MAX_BUFFERED_CHUNKS + 1).fill('3'),
            finish: false,
            timeoutMs: 2000,
        });
        assert.equal(
            response.timedOut,
            false,
            'server kept reading the fragmented body instead of rejecting it'
        );
        assert.equal(response.status, 413);
        assert.notEqual(response.body, 'ok');
    }

    test('polling POST split into more than 10000 chunks is rejected before the body ends', async () => {
        await assertTooManyChunksRejected(false);
    });

    test('JSONP polling POST split into more than 10000 chunks is rejected before the body ends', async () => {
        await assertTooManyChunksRejected(true);
    });
});
