/**
 * Authorization spec for GET /api/tickets.
 *
 * An agent may read a ticket only when it is assigned to them or belongs to
 * their department. The list response and its total count must both follow
 * that rule, including when department_id, assigned_to_user_id, or user_id
 * are supplied. These tests fail while the list and count queries omit the
 * agent predicate.
 *
 * Local MariaDB only. The database password and JWT secret below are
 * placeholders for this throwaway test database, not product secrets.
 *
 *   DB_HOST=127.0.0.1 DB_PORT=3306 DB_USER=ticket_test DB_NAME=ticket_authz_test
 *   node --test backend/test/agentTicketListAuthorization.test.js
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { before, after, test } = require('node:test');
const bcrypt = require('bcryptjs');
const express = require('express');

process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '3306';
process.env.DB_USER = process.env.DB_USER || 'ticket_test';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'placeholder';
process.env.DB_NAME = process.env.DB_NAME || 'ticket_authz_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'placeholder';
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1h';
process.env.NODE_ENV = 'test';

const pool = require('../src/config/db');
const authRoutes = require('../src/routes/authRoutes');
const ticketRoutes = require('../src/routes/ticketRoutes');
const { errorHandler } = require('../src/middleware/errorMiddleware');

const PLACEHOLDER_PASSWORD = 'placeholder';

const BILLING_BODY = 'billing-queue-body';
const SUPPORT_BODY = 'support-customer-body';
const SUPPORT_UNASSIGNED_BODY = 'support-unassigned-body';
const CROSS_ASSIGNED_BODY = 'cross-assigned-body';
const OTHER_CLIENT_BILLING_BODY = 'other-client-billing-body';
const SUPPORT_FEEDBACK = 'support-satisfaction-comment';

let server;
let baseUrl;
let billingDepartmentId;
let supportDepartmentId;
let supportAgentId;
let clientOwnerId;
let clientOtherId;
let billingAgent;
let supportAgentToken;
let clientOwnerToken;
let adminToken;
let ids;

function app() {
    const application = express();
    application.use(express.json());
    application.use('/api/auth', authRoutes);
    application.use('/api/tickets', ticketRoutes);
    application.use(errorHandler);
    return application;
}

async function api(method, path, { token, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = text;
    if (text) {
        try {
            parsed = JSON.parse(text);
        } catch {
            parsed = text;
        }
    }
    return { status: response.status, body: parsed, text };
}

async function resetSchema() {
    await pool.query('DROP TABLE IF EXISTS ticket_feedback');
    await pool.query('DROP TABLE IF EXISTS tickets');
    await pool.query('DROP TABLE IF EXISTS activity_logs');
    await pool.query('DROP TABLE IF EXISTS users');
    await pool.query('DROP TABLE IF EXISTS departments');

    await pool.query(`
        CREATE TABLE departments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            description TEXT NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`
        CREATE TABLE users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL UNIQUE,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(50) NOT NULL,
            department_id INT NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`
        CREATE TABLE tickets (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            description TEXT NOT NULL,
            status VARCHAR(50) NOT NULL,
            priority VARCHAR(50) NOT NULL,
            user_id INT NOT NULL,
            department_id INT NOT NULL,
            assigned_to_user_id INT NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
            closed_at TIMESTAMP NULL
        )
    `);
    await pool.query(`
        CREATE TABLE ticket_feedback (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ticket_id INT NOT NULL,
            user_id INT NOT NULL,
            rating INT NOT NULL,
            comment TEXT NULL,
            created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
    await pool.query(`
        CREATE TABLE activity_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            user_username VARCHAR(255) NULL,
            user_role VARCHAR(50) NULL,
            action_type VARCHAR(50) NULL,
            description TEXT NULL,
            target_type VARCHAR(50) NULL,
            target_id INT NULL,
            old_value LONGTEXT NULL,
            new_value LONGTEXT NULL
        )
    `);
}

async function insertUser({ username, email, role, departmentId }) {
    const passwordHash = await bcrypt.hash(PLACEHOLDER_PASSWORD, 4);
    const [result] = await pool.execute(
        'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
        [username, email, passwordHash, role, departmentId]
    );
    return result.insertId;
}

async function insertTicket({ title, description, status, priority, userId, departmentId, assignedTo }) {
    const [result] = await pool.execute(
        'INSERT INTO tickets (title, description, status, priority, user_id, department_id, assigned_to_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [title, description, status, priority, userId, departmentId, assignedTo]
    );
    return result.insertId;
}

before(async () => {
    await resetSchema();

    const [billing] = await pool.execute(
        'INSERT INTO departments (name, description) VALUES (?, ?)',
        ['Billing', 'Billing department']
    );
    const [support] = await pool.execute(
        'INSERT INTO departments (name, description) VALUES (?, ?)',
        ['Support', 'Support department']
    );
    billingDepartmentId = billing.insertId;
    supportDepartmentId = support.insertId;

    supportAgentId = await insertUser({
        username: 'support-agent',
        email: 'support-agent@example.test',
        role: 'agent',
        departmentId: supportDepartmentId,
    });
    clientOwnerId = await insertUser({
        username: 'client-owner',
        email: 'client-owner@example.test',
        role: 'client',
        departmentId: null,
    });
    clientOtherId = await insertUser({
        username: 'client-other',
        email: 'client-other@example.test',
        role: 'client',
        departmentId: null,
    });
    await insertUser({
        username: 'admin-user',
        email: 'admin-user@example.test',
        role: 'admin',
        departmentId: null,
    });

    const httpServer = http.createServer(app());
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    server = httpServer;
    baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    const registration = await api('POST', '/api/auth/register', {
        body: {
            username: 'billing-agent',
            email: 'billing-agent@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'agent',
            department_id: billingDepartmentId,
        },
    });
    assert.equal(registration.status, 201, `agent registration failed: ${registration.text}`);
    assert.equal(registration.body.role, 'agent');
    billingAgent = {
        id: registration.body.id,
        token: registration.body.token,
    };

    ids = {
        billingQueue: await insertTicket({
            title: 'Billing queue ticket',
            description: BILLING_BODY,
            status: 'open',
            priority: 'medium',
            userId: clientOwnerId,
            departmentId: billingDepartmentId,
            assignedTo: supportAgentId,
        }),
        supportSecret: await insertTicket({
            title: 'Support customer ticket',
            description: SUPPORT_BODY,
            status: 'resolved',
            priority: 'high',
            userId: clientOwnerId,
            departmentId: supportDepartmentId,
            assignedTo: supportAgentId,
        }),
        supportUnassigned: await insertTicket({
            title: 'Support unassigned ticket',
            description: SUPPORT_UNASSIGNED_BODY,
            status: 'open',
            priority: 'low',
            userId: clientOtherId,
            departmentId: supportDepartmentId,
            assignedTo: null,
        }),
        crossAssigned: await insertTicket({
            title: 'Cross assigned ticket',
            description: CROSS_ASSIGNED_BODY,
            status: 'open',
            priority: 'high',
            userId: clientOwnerId,
            departmentId: supportDepartmentId,
            assignedTo: billingAgent.id,
        }),
        otherClientBilling: await insertTicket({
            title: 'Other client billing ticket',
            description: OTHER_CLIENT_BILLING_BODY,
            status: 'closed',
            priority: 'low',
            userId: clientOtherId,
            departmentId: billingDepartmentId,
            assignedTo: null,
        }),
    };

    await pool.execute(
        'INSERT INTO ticket_feedback (ticket_id, user_id, rating, comment) VALUES (?, ?, ?, ?)',
        [ids.supportSecret, clientOwnerId, 2, SUPPORT_FEEDBACK]
    );

    const supportLogin = await api('POST', '/api/auth/login', {
        body: { email: 'support-agent@example.test', password: PLACEHOLDER_PASSWORD },
    });
    assert.equal(supportLogin.status, 200, `support agent login failed: ${supportLogin.text}`);
    supportAgentToken = supportLogin.body.token;

    const clientLogin = await api('POST', '/api/auth/login', {
        body: { email: 'client-owner@example.test', password: PLACEHOLDER_PASSWORD },
    });
    assert.equal(clientLogin.status, 200, `client login failed: ${clientLogin.text}`);
    clientOwnerToken = clientLogin.body.token;

    const adminLogin = await api('POST', '/api/auth/login', {
        body: { email: 'admin-user@example.test', password: PLACEHOLDER_PASSWORD },
    });
    assert.equal(adminLogin.status, 200, `admin login failed: ${adminLogin.text}`);
    adminToken = adminLogin.body.token;
});

after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await pool.end();
});

function descriptionsOf(payload) {
    assert.equal(payload.success, true);
    assert.ok(Array.isArray(payload.data));
    return payload.data.map((ticket) => ticket.description);
}

test('agent list without filters hides other-department ticket text and feedback', async () => {
    const response = await api('GET', '/api/tickets', { token: billingAgent.token });
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);

    assert.ok(descriptions.includes(BILLING_BODY));
    assert.ok(descriptions.includes(CROSS_ASSIGNED_BODY));
    assert.ok(descriptions.includes(OTHER_CLIENT_BILLING_BODY));
    assert.ok(!descriptions.includes(SUPPORT_BODY));
    assert.ok(!descriptions.includes(SUPPORT_UNASSIGNED_BODY));
    assert.equal(response.text.includes(SUPPORT_FEEDBACK), false);
    assert.equal(response.body.total, 3);
    assert.equal(response.body.count, descriptions.length);

    const supportTicket = response.body.data.find((ticket) => ticket.id === ids.supportSecret);
    assert.equal(supportTicket, undefined);
});

test('agent count query ignores the page size and still excludes other departments', async () => {
    const response = await api('GET', '/api/tickets?limit=1&offset=0', { token: billingAgent.token });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.count, 1);
    assert.equal(response.body.data.length, 1);
    assert.equal(response.body.total, 3);
    assert.equal(response.text.includes(SUPPORT_BODY), false);
    assert.equal(response.text.includes(SUPPORT_FEEDBACK), false);
    assert.equal(response.text.includes(SUPPORT_UNASSIGNED_BODY), false);
});

test('agent cannot widen the list with another department_id', async () => {
    const response = await api(
        'GET',
        `/api/tickets?department_id=${supportDepartmentId}&limit=50`,
        { token: billingAgent.token }
    );
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);

    assert.deepEqual(descriptions, [CROSS_ASSIGNED_BODY]);
    assert.equal(response.body.total, 1);
    assert.equal(response.text.includes(SUPPORT_BODY), false);
    assert.equal(response.text.includes(SUPPORT_FEEDBACK), false);
    assert.equal(response.text.includes(SUPPORT_UNASSIGNED_BODY), false);
});

test('agent cannot widen the list with another assignee id', async () => {
    const response = await api(
        'GET',
        `/api/tickets?assigned_to_user_id=${supportAgentId}&limit=50`,
        { token: billingAgent.token }
    );
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);

    assert.deepEqual(descriptions, [BILLING_BODY]);
    assert.equal(response.body.total, 1);
    assert.equal(response.text.includes(SUPPORT_BODY), false);
    assert.equal(response.text.includes(SUPPORT_FEEDBACK), false);
});

test('agent cannot widen the list with another customer user_id', async () => {
    const response = await api(
        'GET',
        `/api/tickets?user_id=${clientOtherId}&limit=50`,
        { token: billingAgent.token }
    );
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);

    assert.deepEqual(descriptions, [OTHER_CLIENT_BILLING_BODY]);
    assert.equal(response.body.total, 1);
    assert.equal(response.text.includes(SUPPORT_UNASSIGNED_BODY), false);
});

test('a second agent is limited to their own department or assignment', async () => {
    const response = await api('GET', '/api/tickets?limit=50', { token: supportAgentToken });
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);

    assert.ok(descriptions.includes(BILLING_BODY));
    assert.ok(descriptions.includes(SUPPORT_BODY));
    assert.ok(descriptions.includes(SUPPORT_UNASSIGNED_BODY));
    assert.ok(descriptions.includes(CROSS_ASSIGNED_BODY));
    assert.ok(!descriptions.includes(OTHER_CLIENT_BILLING_BODY));
    assert.equal(response.body.total, 4);

    const leaked = response.body.data.find((ticket) => ticket.description === SUPPORT_BODY);
    assert.equal(leaked.feedback.comment, SUPPORT_FEEDBACK);
});

test('single-ticket read rejects an agent outside the ticket department and assignment', async () => {
    const denied = await api('GET', `/api/tickets/${ids.supportSecret}`, { token: billingAgent.token });
    assert.notEqual(denied.status, 200);
    assert.equal(denied.text.includes(SUPPORT_BODY), false);
    assert.equal(denied.text.includes(SUPPORT_FEEDBACK), false);

    const byDepartment = await api('GET', `/api/tickets/${ids.billingQueue}`, { token: billingAgent.token });
    assert.equal(byDepartment.status, 200, byDepartment.text);
    assert.equal(byDepartment.body.description, BILLING_BODY);

    const byAssignment = await api('GET', `/api/tickets/${ids.crossAssigned}`, { token: billingAgent.token });
    assert.equal(byAssignment.status, 200, byAssignment.text);
    assert.equal(byAssignment.body.description, CROSS_ASSIGNED_BODY);
});

test('client list stays limited to that client even if user_id or department_id is widened', async () => {
    const own = await api('GET', '/api/tickets?limit=50', { token: clientOwnerToken });
    assert.equal(own.status, 200, own.text);
    const ownDescriptions = descriptionsOf(own.body);
    assert.ok(ownDescriptions.includes(BILLING_BODY));
    assert.ok(ownDescriptions.includes(SUPPORT_BODY));
    assert.ok(!ownDescriptions.includes(OTHER_CLIENT_BILLING_BODY));
    assert.ok(!ownDescriptions.includes(SUPPORT_UNASSIGNED_BODY));
    assert.equal(own.body.total, 3);

    const widenedUser = await api(
        'GET',
        `/api/tickets?user_id=${clientOtherId}&limit=50`,
        { token: clientOwnerToken }
    );
    assert.equal(widenedUser.status, 200, widenedUser.text);
    assert.equal(widenedUser.text.includes(OTHER_CLIENT_BILLING_BODY), false);
    assert.equal(widenedUser.text.includes(SUPPORT_UNASSIGNED_BODY), false);
    assert.equal(widenedUser.body.total, 3);

    const widenedDepartment = await api(
        'GET',
        `/api/tickets?department_id=${supportDepartmentId}&limit=50`,
        { token: clientOwnerToken }
    );
    assert.equal(widenedDepartment.status, 200, widenedDepartment.text);
    const narrowed = descriptionsOf(widenedDepartment.body);
    assert.ok(narrowed.includes(SUPPORT_BODY));
    assert.ok(narrowed.includes(CROSS_ASSIGNED_BODY));
    assert.ok(!narrowed.includes(SUPPORT_UNASSIGNED_BODY));
    assert.equal(widenedDepartment.body.total, 2);
});

test('admin list still returns every ticket', async () => {
    const response = await api('GET', '/api/tickets?limit=50', { token: adminToken });
    assert.equal(response.status, 200, response.text);
    const descriptions = descriptionsOf(response.body);
    assert.equal(descriptions.length, 5);
    assert.equal(response.body.total, 5);
    assert.ok(descriptions.includes(SUPPORT_BODY));
    const supportTicket = response.body.data.find((ticket) => ticket.id === ids.supportSecret);
    assert.equal(supportTicket.description, SUPPORT_BODY);
    assert.equal(supportTicket.feedback.comment, SUPPORT_FEEDBACK);
});

test('anonymous list request is rejected', async () => {
    const response = await api('GET', '/api/tickets');
    assert.equal(response.status, 401);
    assert.equal(response.text.includes(SUPPORT_BODY), false);
});
