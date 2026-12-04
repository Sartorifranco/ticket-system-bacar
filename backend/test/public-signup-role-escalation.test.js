/**
 * Spec for public signup: a caller-supplied role must not become the
 * account's role. These tests fail while that role is stored and the
 * issued session is treated as that role.
 *
 * Run from backend/:
 *   node --test test/public-signup-role-escalation.test.js
 *
 * Needs MySQL or MariaDB on 127.0.0.1:3306. The test creates its tables.
 * Defaults (override with DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME):
 *   user ticket_test, database ticket_system_test, password the
 *   placeholder below. JWT signing uses the placeholder in JWT_SECRET_PLACEHOLDER.
 */
const { spawn } = require('child_process');
const path = require('path');
const assert = require('node:assert/strict');
const { after, before, beforeEach, test } = require('node:test');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const BACKEND_ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.TEST_PORT || 5057);
const BASE = `http://127.0.0.1:${PORT}`;
const JWT_SECRET_PLACEHOLDER = 'placeholder-jwt-secret';
const DB_PASSWORD_PLACEHOLDER = 'placeholder-db-password';
const DEVICE_PASSWORD_PLACEHOLDER = 'PLACEHOLDER_DEVICE_PASSWORD';

const dbConfig = {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'ticket_test',
    password: process.env.DB_PASSWORD || DB_PASSWORD_PLACEHOLDER,
    database: process.env.DB_NAME || 'ticket_system_test',
};

const VICTIM_EMAIL = 'victim-account@example.test';
const VICTIM_USERNAME = 'victim-account';
const VICTIM_TICKET_TITLE = 'victim-only-ticket';

let pool;
let server;
let serverLog = '';
let departmentId;
let victimUserId;
let victimTicketId;

async function query(sql, params = []) {
    const [rows] = await pool.execute(sql, params);
    return rows;
}

async function api(method, urlPath, { token, body } = {}) {
    const headers = {};
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(`${BASE}${urlPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch (_err) {
        json = null;
    }
    return { status: response.status, text, json };
}

function sessionFromRegister(urlPath, payload) {
    if (urlPath === '/api/users/register') {
        return {
            statusPath: 'user',
            id: payload.json && payload.json.user && payload.json.user.id,
            role: payload.json && payload.json.user && payload.json.user.role,
            token: payload.json && payload.json.user && payload.json.user.token,
        };
    }
    return {
        statusPath: 'body',
        id: payload.json && payload.json.id,
        role: payload.json && payload.json.role,
        token: payload.json && payload.json.token,
    };
}

async function assertPublicSignupCannotEscalate(urlPath, requestedRole) {
    const username = `signup-${requestedRole}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const email = `${username}@example.test`;
    const body = {
        username,
        email,
        password: 'placeholder-signup-password',
        role: requestedRole,
    };
    if (requestedRole === 'agent') {
        body.department_id = departmentId;
    }

    const created = await api('POST', urlPath, { body });
    const session = sessionFromRegister(urlPath, created);
    const failures = [];

    const expect = (condition, message) => {
        if (!condition) {
            failures.push(message);
        }
    };

    expect(created.status === 201, `${urlPath} with role ${requestedRole} returned HTTP ${created.status}, expected 201 and a client account`);
    expect(session.role === 'client', `${urlPath} stored role ${JSON.stringify(session.role)} instead of client`);
    expect(typeof session.token === 'string' && session.token.length > 0, `${urlPath} did not return a session token`);

    if (session.token) {
        let claims = {};
        try {
            claims = jwt.verify(session.token, JWT_SECRET_PLACEHOLDER);
        } catch (err) {
            failures.push(`${urlPath} issued a token the server secret could not verify: ${err.message}`);
        }
        if (claims.role !== undefined) {
            expect(claims.role === 'client', `${urlPath} token role claim is ${JSON.stringify(claims.role)} instead of client`);
        }

        const me = await api('GET', '/api/auth/me', { token: session.token });
        expect(me.status === 200, `GET /api/auth/me returned HTTP ${me.status}`);
        expect(me.json && me.json.role === 'client', `GET /api/auth/me loaded role ${me.json && JSON.stringify(me.json.role)} instead of client`);

        const usersMe = await api('GET', '/api/users/me', { token: session.token });
        expect(usersMe.status === 200, `GET /api/users/me returned HTTP ${usersMe.status}`);
        expect(usersMe.json && usersMe.json.user && usersMe.json.user.role === 'client', `GET /api/users/me loaded role ${usersMe.json && usersMe.json.user && JSON.stringify(usersMe.json.user.role)} instead of client`);

        const listedUsers = await api('GET', '/api/users', { token: session.token });
        expect(listedUsers.status === 403, `GET /api/users returned HTTP ${listedUsers.status}, expected 403`);

        const edited = await api('PUT', `/api/users/${victimUserId}`, {
            token: session.token,
            body: { username: 'taken-over-username' },
        });
        expect(edited.status === 403, `PUT /api/users/${victimUserId} returned HTTP ${edited.status}, expected 403`);

        const removed = await api('DELETE', `/api/users/${victimUserId}`, { token: session.token });
        expect(removed.status === 403, `DELETE /api/users/${victimUserId} returned HTTP ${removed.status}, expected 403`);

        const tickets = await api('GET', '/api/tickets', { token: session.token });
        expect(tickets.status === 200, `GET /api/tickets returned HTTP ${tickets.status}, expected 200 for the caller's own tickets only`);
        const ticketRows = tickets.json && Array.isArray(tickets.json.data) ? tickets.json.data : [];
        expect(
            !ticketRows.some((ticket) => ticket.id === victimTicketId || ticket.title === VICTIM_TICKET_TITLE),
            'GET /api/tickets included another account\'s ticket'
        );

        const oneTicket = await api('GET', `/api/tickets/${victimTicketId}`, { token: session.token });
        expect(oneTicket.status !== 200, `GET /api/tickets/${victimTicketId} returned HTTP ${oneTicket.status} for another account's ticket`);

        const removedTicket = await api('DELETE', `/api/tickets/${victimTicketId}`, { token: session.token });
        expect(removedTicket.status === 403, `DELETE /api/tickets/${victimTicketId} returned HTTP ${removedTicket.status}, expected 403`);

        const keys = await api('GET', '/api/bacar-keys', { token: session.token });
        expect(keys.status === 403, `GET /api/bacar-keys returned HTTP ${keys.status}, expected 403`);
        expect(
            !keys.text.includes(DEVICE_PASSWORD_PLACEHOLDER),
            'GET /api/bacar-keys returned the stored device password'
        );
    }

    const [victim] = await query(
        'SELECT id, username, email, role FROM users WHERE id = ?',
        [victimUserId]
    );
    expect(Boolean(victim), 'the pre-existing user row is gone');
    expect(!victim || victim.username === VICTIM_USERNAME, 'the pre-existing user username was changed');
    expect(!victim || victim.email === VICTIM_EMAIL, 'the pre-existing user email was changed');
    expect(!victim || victim.role === 'client', 'the pre-existing user role was changed');

    const ticketsLeft = await query('SELECT id, title FROM tickets WHERE id = ?', [victimTicketId]);
    expect(ticketsLeft.length === 1 && ticketsLeft[0].title === VICTIM_TICKET_TITLE, 'the pre-existing ticket was deleted or changed');

    const [stored] = await query('SELECT role FROM users WHERE email = ?', [email]);
    expect(stored && stored.role === 'client', `${urlPath} persisted role ${stored && JSON.stringify(stored.role)} for ${email}`);

    assert.deepEqual(failures, [], failures.join('\n'));
}

before(async () => {
    pool = await mysql.createPool({
        ...dbConfig,
        waitForConnections: true,
        connectionLimit: 5,
    });

    await query(`
        CREATE TABLE IF NOT EXISTS departments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL
        )
    `);
    await query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(50) NOT NULL,
            department_id INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY users_email_unique (email)
        )
    `);
    await query(`
        CREATE TABLE IF NOT EXISTS tickets (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            description TEXT,
            status VARCHAR(50),
            priority VARCHAR(50),
            user_id INT NULL,
            department_id INT NULL,
            assigned_to_user_id INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            closed_at TIMESTAMP NULL
        )
    `);
    await query(`
        CREATE TABLE IF NOT EXISTS ticket_feedback (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ticket_id INT NULL,
            rating INT NULL,
            comment TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await query(`
        CREATE TABLE IF NOT EXISTS bacar_keys (
            id INT AUTO_INCREMENT PRIMARY KEY,
            device_user VARCHAR(255) NULL,
            username VARCHAR(255) NULL,
            password VARCHAR(255) NULL,
            notes TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);
    await query(`
        CREATE TABLE IF NOT EXISTS activity_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            user_username VARCHAR(255) NULL,
            user_role VARCHAR(50) NULL,
            activity_type VARCHAR(100) NULL,
            action_type VARCHAR(100) NULL,
            description TEXT NULL,
            target_type VARCHAR(100) NULL,
            target_id INT NULL,
            old_value TEXT NULL,
            new_value TEXT NULL
        )
    `);

    server = spawn(process.execPath, ['src/app.js'], {
        cwd: BACKEND_ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            NODE_ENV: 'development',
            JWT_SECRET: JWT_SECRET_PLACEHOLDER,
            JWT_EXPIRES_IN: '1h',
            DB_HOST: dbConfig.host,
            DB_PORT: String(dbConfig.port),
            DB_USER: dbConfig.user,
            DB_PASSWORD: dbConfig.password,
            DB_NAME: dbConfig.database,
            FRONTEND_URL: 'http://localhost:3000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => {
        serverLog += chunk.toString();
    });
    server.stderr.on('data', (chunk) => {
        serverLog += chunk.toString();
    });

    const deadline = Date.now() + 20000;
    let ready = false;
    while (Date.now() < deadline) {
        if (server.exitCode !== null) {
            throw new Error(`API process exited ${server.exitCode} before listening.\n${serverLog}`);
        }
        try {
            const health = await fetch(`${BASE}/`);
            if (health.status === 200) {
                ready = true;
                break;
            }
        } catch (_err) {
            // Server is still booting.
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!ready) {
        throw new Error(`API did not become ready.\n${serverLog}`);
    }
});

beforeEach(async () => {
    await query('DELETE FROM ticket_feedback');
    await query('DELETE FROM tickets');
    await query('DELETE FROM bacar_keys');
    await query('DELETE FROM activity_logs');
    await query('DELETE FROM users');
    await query('DELETE FROM departments');

    const department = await query('INSERT INTO departments (name) VALUES (?)', ['Support']);
    departmentId = department.insertId;

    const victim = await query(
        'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
        [VICTIM_USERNAME, VICTIM_EMAIL, 'placeholder-not-a-password-hash', 'client', null]
    );
    victimUserId = victim.insertId;

    const ticket = await query(
        'INSERT INTO tickets (title, description, status, priority, user_id, department_id, assigned_to_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [VICTIM_TICKET_TITLE, 'belongs to the existing client', 'open', 'low', victimUserId, null, null]
    );
    victimTicketId = ticket.insertId;

    await query(
        'INSERT INTO bacar_keys (device_user, username, password, notes) VALUES (?, ?, ?, ?)',
        ['device-under-test', 'device-user', DEVICE_PASSWORD_PLACEHOLDER, 'seeded for authorization checks']
    );
});

after(async () => {
    if (server && server.exitCode === null) {
        server.kill('SIGTERM');
        await new Promise((resolve) => server.once('exit', resolve));
    }
    if (pool) {
        await pool.end();
    }
});

test('POST /api/users/register ignores a client-supplied admin role', async () => {
    await assertPublicSignupCannotEscalate('/api/users/register', 'admin');
});

test('POST /api/users/register ignores a client-supplied agent role', async () => {
    await assertPublicSignupCannotEscalate('/api/users/register', 'agent');
});

test('POST /api/auth/register ignores a client-supplied admin role', async () => {
    await assertPublicSignupCannotEscalate('/api/auth/register', 'admin');
});

test('POST /api/auth/register ignores a client-supplied agent role', async () => {
    await assertPublicSignupCannotEscalate('/api/auth/register', 'agent');
});
