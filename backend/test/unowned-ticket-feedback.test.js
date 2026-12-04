/**
 * Authorization tests for POST /api/feedback and the ticket reads that return it.
 *
 * These tests exercise the running Express app, mysql2, and MariaDB. They fail
 * while a signed-in user can store a rating on a ticket they do not own, or
 * while ticket reads label that rating with the ticket owner's user id.
 *
 * Run (MariaDB on 127.0.0.1:3306, user ticket_test, password placeholder-db-password,
 * database ticket_system_test):
 *   node --test --test-force-exit test/unowned-ticket-feedback.test.js
 */

const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');

process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '3306';
process.env.DB_USER = 'ticket_test';
process.env.DB_PASSWORD = 'placeholder-db-password';
process.env.DB_NAME = 'ticket_system_test';
process.env.JWT_SECRET = 'placeholder-jwt-secret';
process.env.JWT_EXPIRES_IN = '1h';
process.env.PORT = '5391';
process.env.NODE_ENV = 'test';

const baseUrl = `http://127.0.0.1:${process.env.PORT}`;
let pool;
let departmentId;

function dbConfig() {
    return {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME,
    };
}

async function setupSchema() {
    const conn = await mysql.createConnection(dbConfig());
    await conn.query('DROP TABLE IF EXISTS ticket_feedback, tickets, activity_logs, users, departments');
    await conn.query(`
        CREATE TABLE departments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(255) NOT NULL
        )
    `);
    await conn.query(`
        CREATE TABLE users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            username VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL UNIQUE,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(32) NOT NULL,
            department_id INT NULL
        )
    `);
    await conn.query(`
        CREATE TABLE tickets (
            id INT AUTO_INCREMENT PRIMARY KEY,
            title VARCHAR(255) NOT NULL,
            description TEXT,
            status VARCHAR(32) NOT NULL,
            priority VARCHAR(32) NOT NULL,
            user_id INT NOT NULL,
            assigned_to_user_id INT NULL,
            department_id INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            closed_at TIMESTAMP NULL
        )
    `);
    await conn.query(`
        CREATE TABLE ticket_feedback (
            id INT AUTO_INCREMENT PRIMARY KEY,
            ticket_id INT NOT NULL,
            user_id INT NOT NULL,
            rating INT NOT NULL,
            comment TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_ticket_author (ticket_id, user_id)
        )
    `);
    await conn.query(`
        CREATE TABLE activity_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            user_username VARCHAR(255) NULL,
            user_role VARCHAR(32) NULL,
            action_type VARCHAR(64) NULL,
            description TEXT NULL,
            target_type VARCHAR(64) NULL,
            target_id INT NULL,
            old_value TEXT NULL,
            new_value TEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);
    const [dept] = await conn.query('INSERT INTO departments (name) VALUES (?)', ['Support']);
    await conn.end();
    return dept.insertId;
}

async function waitForServer() {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
            const response = await fetch(`${baseUrl}/`);
            if (response.status === 200) {
                return;
            }
        } catch {
            // Server is still binding the port.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('API did not start');
}

async function register(username, role) {
    const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username,
            email: `${username}@example.test`,
            password: 'placeholder-password',
            role,
            department_id: role === 'agent' ? departmentId : undefined,
        }),
    });
    const body = await response.json();
    assert.equal(response.status, 201, `register ${username} failed: ${JSON.stringify(body)}`);
    return body;
}

async function createTicket({ userId, status, title }) {
    const [result] = await pool.query(
        `INSERT INTO tickets (title, description, status, priority, user_id, department_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [title, 'fixture', status, 'medium', userId, departmentId]
    );
    return result.insertId;
}

async function feedbackRows(ticketId) {
    const [rows] = await pool.query(
        'SELECT id, ticket_id, user_id, rating, comment FROM ticket_feedback WHERE ticket_id = ? ORDER BY id',
        [ticketId]
    );
    return rows;
}

async function postFeedback(token, ticketId, rating, comment, extra) {
    const response = await fetch(`${baseUrl}/api/feedback`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
            ticket_id: ticketId,
            rating,
            comment,
            ...extra,
        }),
    });
    const text = await response.text();
    let body = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = text;
    }
    return { status: response.status, body };
}

async function listTickets(token) {
    const response = await fetch(`${baseUrl}/api/tickets?limit=100&offset=0`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
}

async function getTicket(token, ticketId) {
    const response = await fetch(`${baseUrl}/api/tickets/${ticketId}`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
}

function ticketFromList(payload, ticketId) {
    const ticket = payload.data.find((row) => row.id === ticketId);
    assert.ok(ticket, `ticket ${ticketId} missing from staff list`);
    return ticket;
}

/**
 * First coercion is the caller's own ticket. Every later coercion is the
 * other ticket. sqlstring 2.3.3 calls toSqlString once per placeholder
 * (SqlString.escape), and Number() calls valueOf once. The console.log in
 * the controller interpolates toString and must not consume a read.
 */
function switchingTicketId(firstId, laterId) {
    let reads = 0;
    const read = () => {
        reads += 1;
        return reads === 1 ? firstId : laterId;
    };
    return {
        toSqlString() {
            return String(read());
        },
        valueOf() {
            return read();
        },
        toString() {
            return 'switching-ticket-id';
        },
    };
}

function mockResponse() {
    return {
        statusCode: 200,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

before(async () => {
    departmentId = await setupSchema();
    require('../src/app');
    await waitForServer();
    pool = mysql.createPool(dbConfig());
});

test('a client stores feedback on a closed ticket they opened', async () => {
    const owner = await register('owner-closed', 'client');
    const ticketId = await createTicket({
        userId: owner.id,
        status: 'closed',
        title: 'owner closed',
    });
    const comment = 'owner-closed-review';

    const posted = await postFeedback(owner.token, ticketId, 5, comment);
    assert.equal(posted.status, 201);
    assert.equal(posted.body.success, true);

    const rows = await feedbackRows(ticketId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, owner.id);
    assert.equal(rows[0].ticket_id, ticketId);
    assert.equal(rows[0].rating, 5);
    assert.equal(rows[0].comment, comment);

    const again = await postFeedback(owner.token, ticketId, 4, 'second');
    assert.equal(again.status, 409);
    assert.equal((await feedbackRows(ticketId)).length, 1);
});

test('a client stores feedback on a resolved ticket they opened', async () => {
    const owner = await register('owner-resolved', 'client');
    const ticketId = await createTicket({
        userId: owner.id,
        status: 'resolved',
        title: 'owner resolved',
    });

    const posted = await postFeedback(owner.token, ticketId, 4, 'owner-resolved-review');
    assert.equal(posted.status, 201);
    const rows = await feedbackRows(ticketId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, owner.id);
    assert.equal(rows[0].comment, 'owner-resolved-review');
});

test('feedback is refused for an open ticket and nothing is stored', async () => {
    const owner = await register('owner-open', 'client');
    const ticketId = await createTicket({
        userId: owner.id,
        status: 'open',
        title: 'still open',
    });

    const posted = await postFeedback(owner.token, ticketId, 5, 'too-early');
    assert.notEqual(posted.status, 201);
    assert.equal((await feedbackRows(ticketId)).length, 0);
});

test('an anonymous request does not store feedback', async () => {
    const owner = await register('owner-anon', 'client');
    const ticketId = await createTicket({
        userId: owner.id,
        status: 'closed',
        title: 'needs a token',
    });

    const posted = await postFeedback(null, ticketId, 5, 'no-token');
    assert.equal(posted.status, 401);
    assert.equal((await feedbackRows(ticketId)).length, 0);
});

test('a newly registered client cannot store feedback on another customer closed ticket', async () => {
    const victim = await register('victim-closed', 'client');
    const attacker = await register('attacker-closed', 'client');
    const staff = await register('staff-closed', 'admin');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'closed',
        title: 'victim closed',
    });
    const comment = 'forged-closed-review';

    const posted = await postFeedback(attacker.token, ticketId, 1, comment, {
        user_id: victim.id,
    });

    assert.notEqual(posted.status, 201);
    assert.notEqual(posted.body && posted.body.success, true);
    const rows = await feedbackRows(ticketId);
    assert.equal(rows.length, 0, 'forged feedback row was stored');

    const listed = ticketFromList(await listTickets(staff.token), ticketId);
    assert.equal(listed.feedback, null);
    const detail = await getTicket(staff.token, ticketId);
    assert.equal(detail.feedback, null);
    assert.equal(detail.user_id, victim.id);
});

test('a newly registered client cannot store feedback on another customer resolved ticket', async () => {
    const victim = await register('victim-resolved', 'client');
    const attacker = await register('attacker-resolved', 'client');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'resolved',
        title: 'victim resolved',
    });

    const posted = await postFeedback(attacker.token, ticketId, 2, 'forged-resolved-review');
    assert.notEqual(posted.status, 201);
    assert.equal((await feedbackRows(ticketId)).length, 0);
});

test('owning a different resolved ticket does not authorize feedback on someone else ticket', async () => {
    const victim = await register('victim-other', 'client');
    const attacker = await register('attacker-other', 'client');
    const ownedId = await createTicket({
        userId: attacker.id,
        status: 'resolved',
        title: 'attacker own',
    });
    const victimId = await createTicket({
        userId: victim.id,
        status: 'closed',
        title: 'victim other',
    });

    const posted = await postFeedback(attacker.token, victimId, 1, 'wrong-ticket');
    assert.notEqual(posted.status, 201);
    assert.equal((await feedbackRows(victimId)).length, 0);
    assert.equal((await feedbackRows(ownedId)).length, 0);
});

test('an agent cannot store feedback on a ticket they did not open', async () => {
    const victim = await register('victim-agent', 'client');
    const agent = await register('agent-feedback', 'agent');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'closed',
        title: 'agent target',
    });

    const posted = await postFeedback(agent.token, ticketId, 3, 'agent-forged');
    assert.notEqual(posted.status, 201);
    assert.equal((await feedbackRows(ticketId)).length, 0);
});

test('an admin cannot store feedback on a ticket they did not open', async () => {
    const victim = await register('victim-admin', 'client');
    const admin = await register('admin-feedback', 'admin');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'resolved',
        title: 'admin target',
    });

    const posted = await postFeedback(admin.token, ticketId, 3, 'admin-forged');
    assert.notEqual(posted.status, 201);
    assert.equal((await feedbackRows(ticketId)).length, 0);
});

test('a second customer cannot replace or append feedback the owner already stored', async () => {
    const victim = await register('victim-existing', 'client');
    const attacker = await register('attacker-existing', 'client');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'closed',
        title: 'already rated',
    });
    const original = await postFeedback(victim.token, ticketId, 5, 'real-customer-review');
    assert.equal(original.status, 201);

    const posted = await postFeedback(attacker.token, ticketId, 1, 'appended-forgery');
    assert.notEqual(posted.status, 201);
    const rows = await feedbackRows(ticketId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, victim.id);
    assert.equal(rows[0].comment, 'real-customer-review');
    assert.equal(rows[0].rating, 5);
});

test('ticket list and ticket detail label feedback with the author user id', async () => {
    const victim = await register('victim-label', 'client');
    const author = await register('author-label', 'client');
    const staff = await register('staff-label', 'admin');
    const ticketId = await createTicket({
        userId: victim.id,
        status: 'closed',
        title: 'labeled ticket',
    });
    const comment = 'stored-by-author';
    await pool.query(
        'INSERT INTO ticket_feedback (ticket_id, user_id, rating, comment) VALUES (?, ?, ?, ?)',
        [ticketId, author.id, 2, comment]
    );

    const listed = ticketFromList(await listTickets(staff.token), ticketId);
    assert.ok(listed.feedback);
    assert.equal(listed.feedback.ticket_id, ticketId);
    assert.equal(listed.feedback.user_id, author.id);
    assert.equal(listed.feedback.rating, 2);
    assert.equal(listed.feedback.comment, comment);
    assert.equal(listed.user_id, victim.id);

    const detail = await getTicket(staff.token, ticketId);
    assert.ok(detail.feedback);
    assert.equal(detail.feedback.ticket_id, ticketId);
    assert.equal(detail.feedback.user_id, author.id);
    assert.equal(detail.feedback.rating, 2);
    assert.equal(detail.feedback.comment, comment);
    assert.equal(detail.user_id, victim.id);
});

test('the ticket authorized for feedback is the ticket the insert writes', async () => {
    const victim = await register('victim-switch', 'client');
    const attacker = await register('attacker-switch', 'client');
    const ownedId = await createTicket({
        userId: attacker.id,
        status: 'resolved',
        title: 'checked ticket',
    });
    const victimId = await createTicket({
        userId: victim.id,
        status: 'open',
        title: 'written ticket',
    });
    const comment = 'switched-ticket-review';
    const ticketId = switchingTicketId(ownedId, victimId);
    const response = mockResponse();

    const feedbackController = require('../src/controllers/feedbackController');
    await feedbackController.submitFeedback(
        {
            body: { ticket_id: ticketId, rating: 1, comment },
            user: { id: attacker.id, role: 'client' },
        },
        response
    );

    const victimRows = await feedbackRows(victimId);
    assert.equal(victimRows.length, 0, 'feedback was written to the ticket that was not authorized');
    const [byComment] = await pool.query(
        'SELECT ticket_id, user_id FROM ticket_feedback WHERE comment = ?',
        [comment]
    );
    for (const row of byComment) {
        assert.equal(row.ticket_id, ownedId);
        assert.equal(row.user_id, attacker.id);
        const [tickets] = await pool.query('SELECT user_id, status FROM tickets WHERE id = ?', [row.ticket_id]);
        assert.equal(tickets[0].user_id, attacker.id);
        assert.ok(tickets[0].status === 'resolved' || tickets[0].status === 'closed');
    }
    if (victimRows.length === 0 && byComment.length === 0) {
        assert.notEqual(response.statusCode, 201);
    }
});
