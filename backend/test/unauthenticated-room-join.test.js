/**
 * Security spec for staff-room Socket.IO broadcasts.
 *
 * These tests fail while a socket can join admin, agent, user, or ticket
 * rooms without being that user. They pass once those rooms are limited to
 * the authenticated socket's own id, role, and department, or the socket is
 * disconnected before it can receive the broadcast.
 *
 * Untested on purpose:
 * - leaveRoom does not disclose ticket data.
 * - department-* rooms use the same joinRoom handler, but no controller emits
 *   to them, so there is no broadcast to observe.
 * - notificationSender writes to the database and does not emit socket events.
 * - REST ticket reads already require authenticateToken.
 *
 * Run (MariaDB/MySQL listening on 127.0.0.1:3306, database and user already created):
 *   node --test test/unauthenticated-room-join.test.js
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { io } = require('socket.io-client');

const PORT = 58741;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_HOST = process.env.TEST_DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.TEST_DB_PORT || 3306);
const DB_USER = process.env.TEST_DB_USER || 'ticket_test';
const DB_PASSWORD = process.env.TEST_DB_PASSWORD || 'placeholder-db-password';
const DB_NAME = process.env.TEST_DB_NAME || 'ticket_test';
const JWT_SECRET = process.env.TEST_JWT_SECRET || 'placeholder-jwt-secret';

const USERS = {
    client: { id: 1, username: 'client-opener', role: 'client', department_id: null },
    agent: { id: 2, username: 'agent-one', role: 'agent', department_id: 1 },
    admin: { id: 3, username: 'admin-one', role: 'admin', department_id: null },
    other: { id: 4, username: 'other-client', role: 'client', department_id: null },
};

const DESCRIPTION = 'description-must-not-leak-7f3a';

let server;
let serverLogs = '';
const sockets = [];

function tokenFor(user) {
    return jwt.sign(
        { id: user.id, role: user.role, department_id: user.department_id },
        JWT_SECRET,
        { expiresIn: '1h' }
    );
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function track(socket, events) {
    const received = Object.fromEntries(events.map((eventName) => [eventName, []]));
    for (const eventName of events) {
        socket.on(eventName, (payload) => {
            received[eventName].push(payload);
        });
    }
    return received;
}

async function connect(auth) {
    const socket = io(BASE, {
        auth,
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        timeout: 5000,
    });
    sockets.push(socket);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('socket connect timeout')), 5000);
        socket.once('connect', () => {
            clearTimeout(timer);
            resolve();
        });
        socket.once('connect_error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
    return socket;
}

async function joinRooms(socket, rooms, userId) {
    for (const roomName of rooms) {
        socket.emit('joinRoom', { roomName, userId });
    }
    // joinRoom has no acknowledgement. Give the server time to process the
    // packets before the HTTP handler emits.
    await sleep(300);
}

function closeSockets() {
    while (sockets.length) {
        const socket = sockets.pop();
        socket.removeAllListeners();
        socket.close();
    }
}

async function api(method, urlPath, token, body) {
    const response = await fetch(`${BASE}${urlPath}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        parsed = text;
    }
    return { status: response.status, body: parsed };
}

async function createTicket(title) {
    const result = await api('POST', '/api/tickets', tokenFor(USERS.client), {
        title,
        description: DESCRIPTION,
        priority: 'high',
        department_id: 1,
    });
    assert.equal(result.status, 201, `createTicket failed: ${JSON.stringify(result.body)}`);
    return result.body.ticketId;
}

async function waitFor(socket, eventName, timeoutMs = 3000) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        socket.once(eventName, (payload) => {
            clearTimeout(timer);
            resolve(payload);
        });
    });
}

describe('unauthenticated room join notifications', { concurrency: false }, () => {
    before(async () => {
        const conn = await mysql.createConnection({
            host: DB_HOST,
            port: DB_PORT,
            user: DB_USER,
            password: DB_PASSWORD,
            database: DB_NAME,
            multipleStatements: true,
        });
        await conn.query(`
            DROP TABLE IF EXISTS ticket_comments;
            DROP TABLE IF EXISTS activity_logs;
            DROP TABLE IF EXISTS tickets;
            DROP TABLE IF EXISTS users;

            CREATE TABLE users (
                id INT PRIMARY KEY,
                username VARCHAR(255) NOT NULL,
                email VARCHAR(255) NOT NULL,
                password_hash VARCHAR(255) NOT NULL,
                role VARCHAR(50) NOT NULL,
                department_id INT NULL
            );

            CREATE TABLE tickets (
                id INT AUTO_INCREMENT PRIMARY KEY,
                title VARCHAR(255) NOT NULL,
                description TEXT NOT NULL,
                status VARCHAR(50) NOT NULL,
                priority VARCHAR(50) NOT NULL,
                user_id INT NOT NULL,
                department_id INT NOT NULL,
                assigned_to_user_id INT NULL,
                closed_at DATETIME NULL
            );

            CREATE TABLE ticket_comments (
                id INT AUTO_INCREMENT PRIMARY KEY,
                ticket_id INT NOT NULL,
                user_id INT NOT NULL,
                comment_text TEXT NOT NULL,
                created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE activity_logs (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NULL,
                user_username VARCHAR(255) NULL,
                user_role VARCHAR(50) NULL,
                action_type VARCHAR(100) NULL,
                description TEXT NULL,
                target_type VARCHAR(50) NULL,
                target_id INT NULL,
                old_value LONGTEXT NULL,
                new_value LONGTEXT NULL
            );
        `);
        await conn.query(
            `INSERT INTO users (id, username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?, ?)`,
            [USERS.client.id, USERS.client.username, 'client-opener@example.test', 'placeholder-hash', USERS.client.role, USERS.client.department_id]
        );
        await conn.query(
            `INSERT INTO users (id, username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?, ?)`,
            [USERS.agent.id, USERS.agent.username, 'agent-one@example.test', 'placeholder-hash', USERS.agent.role, USERS.agent.department_id]
        );
        await conn.query(
            `INSERT INTO users (id, username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?, ?)`,
            [USERS.admin.id, USERS.admin.username, 'admin-one@example.test', 'placeholder-hash', USERS.admin.role, USERS.admin.department_id]
        );
        await conn.query(
            `INSERT INTO users (id, username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?, ?)`,
            [USERS.other.id, USERS.other.username, 'other-client@example.test', 'placeholder-hash', USERS.other.role, USERS.other.department_id]
        );
        await conn.end();

        server = spawn(process.execPath, ['src/app.js'], {
            cwd: path.join(__dirname, '..'),
            env: {
                ...process.env,
                PORT: String(PORT),
                DB_HOST,
                DB_PORT: String(DB_PORT),
                DB_USER,
                DB_PASSWORD,
                DB_NAME,
                JWT_SECRET,
                JWT_EXPIRES_IN: '1h',
                NODE_ENV: 'test',
                FRONTEND_URL: 'http://localhost:3000',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        server.stdout.on('data', (chunk) => {
            serverLogs = (serverLogs + chunk.toString()).slice(-8000);
        });
        server.stderr.on('data', (chunk) => {
            serverLogs = (serverLogs + chunk.toString()).slice(-8000);
        });

        const deadline = Date.now() + 15000;
        let ready = false;
        while (Date.now() < deadline) {
            if (server.exitCode !== null) {
                throw new Error(`API process exited early.\n${serverLogs}`);
            }
            try {
                const response = await fetch(`${BASE}/`);
                if (response.status === 200) {
                    ready = true;
                    break;
                }
            } catch {
                // server not listening yet
            }
            await sleep(200);
        }
        if (!ready) {
            throw new Error(`API did not start.\n${serverLogs}`);
        }
    });

    after(async () => {
        closeSockets();
        if (server && server.exitCode === null) {
            server.kill('SIGTERM');
            await sleep(300);
            if (server.exitCode === null) {
                server.kill('SIGKILL');
            }
        }
    });

    test('socket with no token does not receive new ticket title or opener', async () => {
        const title = 'Payroll export for the finance desk';
        const anonymous = await connect({});
        const emptyToken = await connect({ token: '' });
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const agent = await connect({ token: tokenFor(USERS.agent) });
        const anonymousEvents = track(anonymous, ['newTicket']);
        const emptyTokenEvents = track(emptyToken, ['newTicket']);
        const adminWait = waitFor(admin, 'newTicket');
        const agentWait = waitFor(agent, 'newTicket');

        await joinRooms(anonymous, ['admin', 'agent'], USERS.admin.id);
        await joinRooms(emptyToken, ['admin', 'agent'], USERS.agent.id);

        const ticketId = await createTicket(title);
        const adminEvent = await adminWait;
        const agentEvent = await agentWait;
        await sleep(400);

        assert.ok(adminEvent, `admin did not receive newTicket.\n${serverLogs}`);
        assert.ok(agentEvent, `agent did not receive newTicket.\n${serverLogs}`);
        assert.equal(adminEvent.ticketId, ticketId);
        assert.match(adminEvent.message, new RegExp(title));
        assert.match(adminEvent.message, new RegExp(USERS.client.username));
        assert.equal(adminEvent.message.includes(DESCRIPTION), false);
        assert.match(agentEvent.message, new RegExp(title));
        assert.match(agentEvent.message, new RegExp(USERS.client.username));
        assert.deepEqual(
            anonymousEvents.newTicket,
            [],
            `anonymous socket received newTicket ${JSON.stringify(anonymousEvents.newTicket)}`
        );
        assert.deepEqual(
            emptyTokenEvents.newTicket,
            [],
            `empty-token socket received newTicket ${JSON.stringify(emptyTokenEvents.newTicket)}`
        );
        closeSockets();
    });

    test('a client token cannot join the admin or agent room by supplying another user id', async () => {
        const title = 'Badge printer outage in the lobby';
        const client = await connect({ token: tokenFor(USERS.client) });
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const clientEvents = track(client, ['newTicket']);
        const adminWait = waitFor(admin, 'newTicket');

        await joinRooms(client, ['admin'], USERS.admin.id);
        await joinRooms(client, ['agent'], USERS.agent.id);

        await createTicket(title);
        const adminEvent = await adminWait;
        await sleep(400);

        assert.ok(adminEvent, 'admin did not receive newTicket');
        assert.match(adminEvent.message, new RegExp(title));
        assert.match(adminEvent.message, new RegExp(USERS.client.username));
        assert.deepEqual(
            clientEvents.newTicket,
            [],
            `client socket received newTicket ${JSON.stringify(clientEvents.newTicket)}`
        );
        closeSockets();
    });

    test('an agent token cannot join the admin room', async () => {
        const title = 'VPN token replacement for the night shift';
        const ticketId = await createTicket(title);
        const agent = await connect({ token: tokenFor(USERS.agent) });
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const agentEvents = track(agent, ['ticketDeleted']);
        const adminWait = waitFor(admin, 'ticketDeleted');

        await joinRooms(agent, ['admin'], USERS.admin.id);

        const deleted = await api('DELETE', `/api/tickets/${ticketId}`, tokenFor(USERS.admin));
        assert.equal(deleted.status, 200, `delete failed: ${JSON.stringify(deleted.body)}`);
        const adminEvent = await adminWait;
        await sleep(400);

        assert.ok(adminEvent, 'admin did not receive ticketDeleted');
        assert.equal(adminEvent.ticketId, ticketId);
        assert.match(adminEvent.message, new RegExp(USERS.admin.username));
        assert.deepEqual(
            agentEvents.ticketDeleted,
            [],
            `agent socket received admin ticketDeleted ${JSON.stringify(agentEvents.ticketDeleted)}`
        );
        closeSockets();
    });

    test('ticket updates and assignments are not delivered to rooms the caller does not own', async () => {
        const title = 'Loading dock camera offline';
        const ticketId = await createTicket(title);
        const anonymous = await connect({});
        const otherClient = await connect({ token: tokenFor(USERS.other) });
        const owner = await connect({ token: tokenFor(USERS.client) });
        const agent = await connect({ token: tokenFor(USERS.agent) });
        const admin = await connect({ token: tokenFor(USERS.admin) });

        const anonymousEvents = track(anonymous, ['ticketUpdated', 'ticketAssigned']);
        const otherEvents = track(otherClient, ['ticketUpdated', 'ticketAssigned']);
        const ownerWait = waitFor(owner, 'ticketUpdated');
        const agentWait = waitFor(agent, 'ticketAssigned');
        const adminWait = waitFor(admin, 'ticketUpdated');

        await joinRooms(anonymous, ['admin', `ticket-${ticketId}`, `user-${USERS.client.id}`], USERS.client.id);
        await joinRooms(otherClient, [`ticket-${ticketId}`, `user-${USERS.agent.id}`], USERS.agent.id);
        await joinRooms(owner, [`user-${USERS.client.id}`], USERS.client.id);
        await joinRooms(agent, [`user-${USERS.agent.id}`], USERS.agent.id);

        const updated = await api('PUT', `/api/tickets/${ticketId}`, tokenFor(USERS.admin), {
            status: 'in-progress',
            assigned_to_user_id: USERS.agent.id,
        });
        assert.equal(updated.status, 200, `update failed: ${JSON.stringify(updated.body)}`);

        const ownerEvent = await ownerWait;
        const agentEvent = await agentWait;
        const adminEvent = await adminWait;
        await sleep(400);

        assert.ok(ownerEvent, 'ticket owner did not receive ticketUpdated');
        assert.equal(ownerEvent.ticketId, ticketId);
        assert.ok(agentEvent, 'assigned agent did not receive ticketAssigned');
        assert.equal(agentEvent.ticketId, ticketId);
        assert.ok(adminEvent, 'admin did not receive ticketUpdated');
        assert.equal(adminEvent.ticketId, ticketId);
        assert.match(adminEvent.message, new RegExp(USERS.admin.username));
        assert.deepEqual(anonymousEvents.ticketUpdated, [], `anonymous socket received ticketUpdated ${JSON.stringify(anonymousEvents.ticketUpdated)}`);
        assert.deepEqual(anonymousEvents.ticketAssigned, [], `anonymous socket received ticketAssigned ${JSON.stringify(anonymousEvents.ticketAssigned)}`);
        assert.deepEqual(otherEvents.ticketUpdated, [], `other client received ticketUpdated ${JSON.stringify(otherEvents.ticketUpdated)}`);
        assert.deepEqual(otherEvents.ticketAssigned, [], `other client received ticketAssigned ${JSON.stringify(otherEvents.ticketAssigned)}`);
        closeSockets();
    });

    test('comment notifications are not delivered to rooms the caller does not own', async () => {
        const title = 'Replacement access card for the warehouse';
        const ticketId = await createTicket(title);
        const assigned = await api('PUT', `/api/tickets/${ticketId}`, tokenFor(USERS.admin), {
            assigned_to_user_id: USERS.agent.id,
        });
        assert.equal(assigned.status, 200, `assign failed: ${JSON.stringify(assigned.body)}`);

        const anonymous = await connect({});
        const otherClient = await connect({ token: tokenFor(USERS.other) });
        const agent = await connect({ token: tokenFor(USERS.agent) });
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const anonymousEvents = track(anonymous, ['newComment']);
        const otherEvents = track(otherClient, ['newComment']);
        const agentWait = waitFor(agent, 'newComment');
        const adminWait = waitFor(admin, 'newComment');

        await joinRooms(anonymous, ['admin', `user-${USERS.agent.id}`], USERS.agent.id);
        await joinRooms(otherClient, [`ticket-${ticketId}`], USERS.other.id);
        await joinRooms(agent, [`user-${USERS.agent.id}`], USERS.agent.id);

        const commented = await api('POST', `/api/tickets/${ticketId}/comments`, tokenFor(USERS.client), {
            comment_text: 'The card was lost near the side entrance.',
        });
        assert.equal(commented.status, 201, `comment failed: ${JSON.stringify(commented.body)}`);

        const agentEvent = await agentWait;
        const adminEvent = await adminWait;
        await sleep(400);

        assert.ok(agentEvent, 'assigned agent did not receive newComment');
        assert.equal(agentEvent.ticketId, ticketId);
        assert.ok(adminEvent, 'admin did not receive newComment');
        assert.equal(adminEvent.ticketId, ticketId);
        assert.match(adminEvent.message, new RegExp(`ticket #${ticketId}`));
        assert.deepEqual(anonymousEvents.newComment, [], `anonymous socket received newComment ${JSON.stringify(anonymousEvents.newComment)}`);
        assert.deepEqual(otherEvents.newComment, [], `other client received newComment ${JSON.stringify(otherEvents.newComment)}`);
        closeSockets();
    });

    test('ticket deletion is not delivered to another user room or an anonymous admin join', async () => {
        const title = 'After-hours alarm panel fault';
        const ticketId = await createTicket(title);
        const anonymous = await connect({});
        const otherClient = await connect({ token: tokenFor(USERS.other) });
        const owner = await connect({ token: tokenFor(USERS.client) });
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const anonymousEvents = track(anonymous, ['ticketDeleted']);
        const otherEvents = track(otherClient, ['ticketDeleted']);
        const ownerWait = waitFor(owner, 'ticketDeleted');
        const adminWait = waitFor(admin, 'ticketDeleted');

        await joinRooms(anonymous, ['admin'], USERS.admin.id);
        await joinRooms(otherClient, [`user-${USERS.client.id}`], USERS.client.id);
        await joinRooms(owner, [`user-${USERS.client.id}`], USERS.client.id);

        const deleted = await api('DELETE', `/api/tickets/${ticketId}`, tokenFor(USERS.admin));
        assert.equal(deleted.status, 200, `delete failed: ${JSON.stringify(deleted.body)}`);
        const ownerEvent = await ownerWait;
        const adminEvent = await adminWait;
        await sleep(400);

        assert.ok(ownerEvent, 'owner did not receive ticketDeleted');
        assert.equal(ownerEvent.ticketId, ticketId);
        assert.ok(adminEvent, 'admin did not receive ticketDeleted');
        assert.equal(adminEvent.ticketId, ticketId);
        assert.match(adminEvent.message, new RegExp(USERS.admin.username));
        assert.deepEqual(anonymousEvents.ticketDeleted, [], `anonymous socket received ticketDeleted ${JSON.stringify(anonymousEvents.ticketDeleted)}`);
        assert.deepEqual(otherEvents.ticketDeleted, [], `other client received ticketDeleted ${JSON.stringify(otherEvents.ticketDeleted)}`);
        closeSockets();
    });

    test('a socket that presents a token that fails verification is disconnected', async () => {
        const socket = io(BASE, {
            auth: { token: 'placeholder-not-a-jwt' },
            transports: ['websocket'],
            reconnection: false,
            forceNew: true,
            timeout: 5000,
        });
        sockets.push(socket);
        const disconnected = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('invalid token socket stayed up')), 5000);
            socket.on('disconnect', () => {
                clearTimeout(timer);
                resolve(true);
            });
            socket.on('connect_error', () => {
                clearTimeout(timer);
                resolve(true);
            });
        });
        assert.equal(disconnected, true);
        assert.equal(socket.connected, false);
        socket.emit('joinRoom', { roomName: 'admin', userId: USERS.admin.id });
        const events = track(socket, ['newTicket']);
        const admin = await connect({ token: tokenFor(USERS.admin) });
        const adminWait = waitFor(admin, 'newTicket');
        await createTicket('This title must stay on the admin socket only');
        const adminEvent = await adminWait;
        await sleep(400);
        assert.ok(adminEvent, 'admin did not receive newTicket after invalid-token check');
        assert.deepEqual(events.newTicket, []);
        closeSockets();
    });
});
