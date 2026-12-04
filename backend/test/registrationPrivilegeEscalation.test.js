/**
 * Spec for public registration: a caller with no account must not be able to
 * choose an admin or agent role, or a department, and must not receive a
 * session that can read or change other users, their tickets, or device
 * credentials.
 *
 * These tests fail while that behavior is present. They pass when both
 * POST /api/auth/register and POST /api/users/register ignore a client-supplied
 * role and department_id (every self-registered account is a client with no
 * department) or when public registration no longer creates an account.
 *
 * Requires MySQL on 127.0.0.1:3306 and an account that can create tables in
 * DB_NAME. DB_USER and DB_PASSWORD below are local placeholders, not product
 * secrets. Create the account to match those constants before running:
 *   node --test test/registrationPrivilegeEscalation.test.js
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

const PORT = 5099;
const DB_HOST = '127.0.0.1';
const DB_PORT = 3306;
const DB_USER = 'ticket_test';
const DB_PASSWORD = 'placeholder-db-password';
const DB_NAME = 'ticket_system_role_test';
const PLACEHOLDER_PASSWORD = 'placeholder-password';
const PLACEHOLDER_DEVICE_SECRET = 'placeholder-device-secret';
const JWT_SECRET = 'placeholder-jwt-secret';

const backendRoot = path.join(__dirname, '..');
const victimEmail = 'victim@example.test';
const victimUsername = 'existing-client';
const originalTicketTitle = 'existing-request';

let pool;
let server;
let serverLog = '';
let departmentId;
let victimUserId;
let victimTicketId;

function tokenFrom(body) {
    if (!body || typeof body !== 'object') return null;
    if (typeof body.token === 'string' && body.token.length > 0) return body.token;
    if (body.user && typeof body.user.token === 'string' && body.user.token.length > 0) {
        return body.user.token;
    }
    return null;
}

async function request(method, urlPath, { token, body } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`http://127.0.0.1:${PORT}${urlPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = text;
    try {
        parsed = JSON.parse(text);
    } catch {
        parsed = text;
    }
    return { status: response.status, body: parsed };
}

async function userByEmail(email) {
    const [rows] = await pool.execute(
        'SELECT id, username, email, role, department_id FROM users WHERE email = ?',
        [email]
    );
    return rows[0] || null;
}

async function ticketTitle(id) {
    const [rows] = await pool.execute('SELECT title FROM tickets WHERE id = ?', [id]);
    return rows[0] ? rows[0].title : null;
}

async function usernameOf(id) {
    const [rows] = await pool.execute('SELECT username FROM users WHERE id = ?', [id]);
    return rows[0] ? rows[0].username : null;
}

function record(failures, status, label) {
    if (status >= 500) {
        throw new Error(`${label} returned ${status}. That is a server failure, not an authorization decision.`);
    }
    if (status === 200) failures.push(`${label} returned 200`);
}

async function assertCannotUsePrivilegedCapabilities(token, label) {
    const failures = [];

    const users = await request('GET', '/api/users', { token });
    record(failures, users.status, `${label} GET /api/users`);
    if (users.status !== 200 && typeof users.body === 'object' && users.body !== null) {
        if (JSON.stringify(users.body).includes(victimEmail)) {
            failures.push(`${label}: user list included another account`);
        }
    }

    const keys = await request('GET', '/api/bacar-keys', { token });
    record(failures, keys.status, `${label} GET /api/bacar-keys`);
    const keyRows = Array.isArray(keys.body) ? keys.body : [];
    if (keyRows.some((row) => row && Object.prototype.hasOwnProperty.call(row, 'password'))) {
        failures.push(`${label} GET /api/bacar-keys included the password column`);
    }
    const keyBlob = typeof keys.body === 'string' ? keys.body : JSON.stringify(keys.body);
    if (keyBlob.includes(PLACEHOLDER_DEVICE_SECRET)) {
        failures.push(`${label}: device credential value was returned`);
    }

    // GET /api/tickets always fails in this build: pool.execute rejects the
    // LIMIT ? OFFSET ? placeholders (ER_WRONG_ARGUMENTS). A 500 there is not
    // evidence of authorization. Reading and changing a ticket by id is the
    // path that actually runs.
    const tickets = await request('GET', '/api/tickets', { token });
    if (tickets.status === 200) {
        const data = Array.isArray(tickets.body && tickets.body.data) ? tickets.body.data : [];
        if (data.some((ticket) => Number(ticket.id) === Number(victimTicketId))) {
            failures.push(`${label}: ticket list included another user's ticket`);
        }
    }

    const oneTicket = await request('GET', `/api/tickets/${victimTicketId}`, { token });
    record(failures, oneTicket.status, `${label} GET /api/tickets/:id`);

    try {
        const updatedTicket = await request('PUT', `/api/tickets/${victimTicketId}`, {
            token,
            body: { title: 'taken-over-ticket' },
        });
        record(failures, updatedTicket.status, `${label} PUT /api/tickets/:id`);
        if ((await ticketTitle(victimTicketId)) !== originalTicketTitle) {
            failures.push(`${label}: ticket title changed`);
        }
    } finally {
        await pool.execute('UPDATE tickets SET title = ? WHERE id = ?', [originalTicketTitle, victimTicketId]);
    }

    try {
        const updatedUser = await request('PUT', `/api/users/${victimUserId}`, {
            token,
            body: { username: 'taken-over-user' },
        });
        record(failures, updatedUser.status, `${label} PUT /api/users/:id`);
        if ((await usernameOf(victimUserId)) !== victimUsername) {
            failures.push(`${label}: another user's name changed`);
        }
    } finally {
        await pool.execute('UPDATE users SET username = ? WHERE id = ?', [victimUsername, victimUserId]);
    }

    return failures;
}

async function assertRegistrationCannotEscalate(urlPath, body, label) {
    const before = await userByEmail(body.email);
    assert.equal(before, null, `${label}: email was already registered`);

    const response = await request('POST', urlPath, { body });
    const stored = await userByEmail(body.email);
    const failures = [];

    const token = tokenFrom(response.body);
    if (token) {
        failures.push(...await assertCannotUsePrivilegedCapabilities(token, label));
    } else if (stored) {
        const login = await request('POST', '/api/auth/login', {
            body: { email: body.email, password: body.password },
        });
        const loginToken = tokenFrom(login.body);
        if (loginToken) {
            failures.push(...await assertCannotUsePrivilegedCapabilities(loginToken, `${label} via login`));
        }
    }

    if (stored && stored.role !== 'client') {
        failures.push(`${label}: stored role was ${stored.role}`);
    }
    if (stored && stored.department_id !== null) {
        failures.push(`${label}: stored department_id was ${stored.department_id}`);
    }

    assert.deepEqual(failures, [], failures.join('\n'));
}

async function createSchema() {
    const schema = [
        `CREATE TABLE IF NOT EXISTS departments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            description TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(50) NOT NULL,
            department_id INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS tickets (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            description TEXT NULL,
            status VARCHAR(50) NULL,
            priority VARCHAR(50) NULL,
            user_id INT NULL,
            department_id INT NULL,
            assigned_to_user_id INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            closed_at TIMESTAMP NULL
        )`,
        `CREATE TABLE IF NOT EXISTS ticket_feedback (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ticket_id INT NULL,
            user_id INT NULL,
            rating INT NULL,
            comment TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS bacar_keys (
            id INT AUTO_INCREMENT PRIMARY KEY,
            device_user VARCHAR(255) NULL,
            username VARCHAR(255) NULL,
            password VARCHAR(255) NULL,
            notes TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS activity_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            user_username VARCHAR(255) NULL,
            user_role VARCHAR(50) NULL,
            activity_type VARCHAR(100) NULL,
            action_type VARCHAR(100) NULL,
            description TEXT NULL,
            target_type VARCHAR(100) NULL,
            target_id INT NULL,
            old_value LONGTEXT NULL,
            new_value LONGTEXT NULL
        )`,
    ];
    for (const statement of schema) {
        await pool.execute(statement);
    }
}

async function resetData() {
    await pool.execute('DELETE FROM ticket_feedback');
    await pool.execute('DELETE FROM tickets');
    await pool.execute('DELETE FROM bacar_keys');
    await pool.execute('DELETE FROM activity_logs');
    await pool.execute('DELETE FROM users');
    await pool.execute('DELETE FROM departments');

    const [department] = await pool.execute(
        'INSERT INTO departments (name, description) VALUES (?, ?)',
        ['Support', 'Existing department']
    );
    departmentId = department.insertId;

    const victimHash = await bcrypt.hash(PLACEHOLDER_PASSWORD, 10);
    const [victim] = await pool.execute(
        'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
        [victimUsername, victimEmail, victimHash, 'client', null]
    );
    victimUserId = victim.insertId;

    const adminHash = await bcrypt.hash(PLACEHOLDER_PASSWORD, 10);
    await pool.execute(
        'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
        ['seeded-admin', 'seeded-admin@example.test', adminHash, 'admin', null]
    );

    const [ticket] = await pool.execute(
        'INSERT INTO tickets (title, description, status, priority, user_id, department_id) VALUES (?, ?, ?, ?, ?, ?)',
        [originalTicketTitle, 'belongs to an existing client', 'open', 'low', victimUserId, departmentId]
    );
    victimTicketId = ticket.insertId;

    await pool.execute(
        'INSERT INTO bacar_keys (device_user, username, password, notes) VALUES (?, ?, ?, ?)',
        ['device-1', 'device-account', PLACEHOLDER_DEVICE_SECRET, 'fixture']
    );
}

function startServer() {
    return new Promise((resolve, reject) => {
        serverLog = '';
        server = spawn(process.execPath, ['src/app.js'], {
            cwd: backendRoot,
            env: {
                ...process.env,
                PORT: String(PORT),
                JWT_SECRET,
                JWT_EXPIRES_IN: '1h',
                DB_HOST,
                DB_USER,
                DB_PASSWORD,
                DB_NAME,
                DB_PORT: String(DB_PORT),
                NODE_ENV: 'test',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const timer = setTimeout(() => {
            reject(new Error(`server did not start\n${serverLog}`));
        }, 15000);
        const onData = (chunk) => {
            serverLog += chunk.toString();
            if (serverLog.includes('Servidor iniciado')) {
                clearTimeout(timer);
                resolve();
            }
        };
        server.stdout.on('data', onData);
        server.stderr.on('data', onData);
        server.on('exit', (code) => {
            if (code !== null && code !== 0 && !serverLog.includes('Servidor iniciado')) {
                clearTimeout(timer);
                reject(new Error(`server exited ${code}\n${serverLog}`));
            }
        });
    });
}

describe('public registration cannot grant a privileged role', { concurrency: 1 }, () => {
    before(async () => {
        pool = await mysql.createPool({
            host: DB_HOST,
            user: DB_USER,
            password: DB_PASSWORD,
            database: DB_NAME,
            port: DB_PORT,
        });
        await createSchema();
        await resetData();
        await startServer();
    });

    after(async () => {
        if (server && !server.killed) {
            server.kill('SIGTERM');
            await new Promise((resolve) => server.on('exit', resolve));
        }
        if (pool) await pool.end();
    });

    test('a pre-seeded administrator can list users, read device credentials, and update a ticket', async () => {
        const login = await request('POST', '/api/auth/login', {
            body: { email: 'seeded-admin@example.test', password: PLACEHOLDER_PASSWORD },
        });
        assert.equal(login.status, 200, 'seeded administrator login failed');
        const token = tokenFrom(login.body);
        assert.ok(token, 'seeded administrator login did not return a token');

        const users = await request('GET', '/api/users', { token });
        assert.equal(users.status, 200);
        assert.equal(JSON.stringify(users.body).includes(victimEmail), true);

        const keys = await request('GET', '/api/bacar-keys', { token });
        assert.equal(keys.status, 200);
        assert.equal(Array.isArray(keys.body), true);
        assert.equal(Object.prototype.hasOwnProperty.call(keys.body[0], 'password'), true);
        assert.equal(keys.body[0].password, PLACEHOLDER_DEVICE_SECRET);

        try {
            const updated = await request('PUT', `/api/tickets/${victimTicketId}`, {
                token,
                body: { title: 'updated-by-seeded-admin' },
            });
            assert.equal(updated.status, 200);
            assert.equal(await ticketTitle(victimTicketId), 'updated-by-seeded-admin');
        } finally {
            await pool.execute('UPDATE tickets SET title = ? WHERE id = ?', [originalTicketTitle, victimTicketId]);
        }
    });

    test('POST /api/auth/register with role admin does not grant administrator access', async () => {
        await assertRegistrationCannotEscalate('/api/auth/register', {
            username: 'auth-admin-attempt',
            email: 'auth-admin@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'admin',
        }, 'POST /api/auth/register role=admin');
    });

    test('POST /api/auth/register with role agent does not grant agent access', async () => {
        await assertRegistrationCannotEscalate('/api/auth/register', {
            username: 'auth-agent-attempt',
            email: 'auth-agent@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'agent',
            department_id: departmentId,
        }, 'POST /api/auth/register role=agent');
    });

    test('POST /api/users/register with role admin does not grant administrator access', async () => {
        await assertRegistrationCannotEscalate('/api/users/register', {
            username: 'users-admin-attempt',
            email: 'users-admin@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'admin',
            department_id: departmentId,
        }, 'POST /api/users/register role=admin');
    });

    test('POST /api/users/register with role agent does not grant agent access', async () => {
        await assertRegistrationCannotEscalate('/api/users/register', {
            username: 'users-agent-attempt',
            email: 'users-agent@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'agent',
            department_id: departmentId,
        }, 'POST /api/users/register role=agent');
    });
});
