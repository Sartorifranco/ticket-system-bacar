'use strict';

/**
 * Activity logs must not disclose password hashes.
 *
 * These tests exercise the product routes: an administrator updates or deletes
 * another user, then reads GET /api/activity-logs. They fail while the stored
 * password hash is copied into the log and returned by that API.
 *
 * Requires MariaDB/MySQL on 127.0.0.1. Defaults (override with DB_* / JWT_SECRET):
 *   user ticket_test, password placeholder-db-password, database ticket_hash_disclosure_test
 *
 *   node --test backend/test/passwordHashActivityLog.test.js
 */

process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '3306';
process.env.DB_USER = process.env.DB_USER || 'ticket_test';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'placeholder-db-password';
process.env.DB_NAME = process.env.DB_NAME || 'ticket_hash_disclosure_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'placeholder-jwt-secret';
process.env.NODE_ENV = 'test';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const express = require('express');
const mysql = require('mysql2/promise');

const PLACEHOLDER_PASSWORD = 'placeholder-password';
const PLACEHOLDER_NEW_PASSWORD = 'placeholder-new-password';

let server;
let pool;
let adminId;

function dbConfig(database) {
    return {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database,
    };
}

function containsSecret(value, secret) {
    if (typeof secret !== 'string' || secret.length < 20) {
        throw new Error('test setup did not produce a password hash');
    }
    const seen = new Set();
    function walk(current) {
        if (current == null || seen.has(current)) {
            return false;
        }
        if (typeof current === 'string') {
            return current.includes(secret);
        }
        if (typeof current !== 'object') {
            return false;
        }
        seen.add(current);
        if (Array.isArray(current)) {
            return current.some(walk);
        }
        return Object.keys(current).some((key) => walk(key) || walk(current[key]));
    }
    return walk(value);
}

function usernameOf(value) {
    let current = value;
    if (typeof current === 'string') {
        try {
            current = JSON.parse(current);
        } catch (_err) {
            return undefined;
        }
    }
    if (current && typeof current === 'object' && typeof current.username === 'string') {
        return current.username;
    }
    return undefined;
}

async function request(method, path, { token, body } = {}) {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    if (text) {
        try {
            payload = JSON.parse(text);
        } catch (_err) {
            payload = null;
        }
    }
    return { status: response.status, payload };
}

function adminToken() {
    return jwt.sign({ id: adminId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function insertUser({ username, email, role, password }) {
    const passwordHash = await bcrypt.hash(password, 10);
    const [result] = await pool.execute(
        'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
        [username, email, passwordHash, role, null]
    );
    return { id: result.insertId, passwordHash };
}

async function storedHash(userId) {
    const [rows] = await pool.execute('SELECT password_hash FROM users WHERE id = ?', [userId]);
    return rows[0] ? rows[0].password_hash : null;
}

before(async () => {
    const bootstrap = await mysql.createConnection(dbConfig(undefined));
    await bootstrap.query(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME}\``);
    await bootstrap.end();

    const setup = await mysql.createConnection(dbConfig(process.env.DB_NAME));
    await setup.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT NOT NULL AUTO_INCREMENT,
            username VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(32) NOT NULL,
            department_id INT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY email (email)
        )
    `);
    await setup.query(`
        CREATE TABLE IF NOT EXISTS activity_logs (
            id INT NOT NULL AUTO_INCREMENT,
            user_id INT NULL,
            user_username VARCHAR(255) NULL,
            user_role VARCHAR(32) NULL,
            action_type VARCHAR(64) NULL,
            ticket_id INT NULL,
            activity_type VARCHAR(64) NULL,
            description TEXT NULL,
            target_type VARCHAR(64) NULL,
            target_id INT NULL,
            old_value LONGTEXT NULL,
            new_value LONGTEXT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id)
        )
    `);
    await setup.end();

    pool = require('../src/config/db');
    const userRoutes = require('../src/routes/userRoutes');
    const activityLogRoutes = require('../src/routes/activityLogRoutes');
    const { errorHandler } = require('../src/middleware/errorMiddleware');

    const app = express();
    app.use(express.json());
    app.use('/api/users', userRoutes);
    app.use('/api/activity-logs', activityLogRoutes);
    app.use(errorHandler);

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });

    await pool.execute('DELETE FROM activity_logs');
    await pool.execute('DELETE FROM users');

    const admin = await insertUser({
        username: 'audit-admin',
        email: 'audit-admin@example.test',
        role: 'admin',
        password: PLACEHOLDER_PASSWORD,
    });
    adminId = admin.id;
});

after(async () => {
    if (server) {
        await new Promise((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
        });
    }
    if (pool) {
        await pool.end();
    }
});

test('registering a user does not put a password hash in the activity log', async () => {
    const token = adminToken();
    const created = await request('POST', '/api/users/register', {
        body: {
            username: 'registered-client',
            email: 'registered-client@example.test',
            password: PLACEHOLDER_PASSWORD,
            role: 'client',
        },
    });
    assert.equal(created.status, 201);

    const logs = await request('GET', '/api/activity-logs?limit=50&offset=0', { token });
    assert.equal(logs.status, 200);
    const entry = (logs.payload.data || []).find(
        (log) => log.action === 'created' && usernameOf(log.new_value) === 'registered-client'
    );
    assert.ok(entry, 'expected a user-created activity log');
    const hash = await storedHash(created.payload.user.id);
    assert.equal(
        containsSecret(entry, hash),
        false,
        'registration activity log disclosed the stored password hash'
    );
    assert.equal(
        containsSecret(created.payload, hash),
        false,
        'registration response disclosed the stored password hash'
    );
});

test('signing in does not put a password hash in the activity log', async () => {
    const subject = await insertUser({
        username: 'login-client',
        email: 'login-client@example.test',
        role: 'client',
        password: PLACEHOLDER_PASSWORD,
    });
    const loggedIn = await request('POST', '/api/users/login', {
        body: {
            email: 'login-client@example.test',
            password: PLACEHOLDER_PASSWORD,
        },
    });
    assert.equal(loggedIn.status, 200);

    const logs = await request('GET', '/api/activity-logs?limit=50&offset=0', { token: adminToken() });
    assert.equal(logs.status, 200);
    const entry = (logs.payload.data || []).find(
        (log) => log.action === 'login' && Number(log.target_id) === subject.id
    );
    assert.ok(entry, 'expected a login activity log');
    assert.equal(
        containsSecret(logs.payload, subject.passwordHash),
        false,
        'login activity log disclosed the stored password hash'
    );
    assert.equal(
        containsSecret(loggedIn.payload, subject.passwordHash),
        false,
        'login response disclosed the stored password hash'
    );
});

test('an administrator profile edit returns the other user password hash in the activity log', async () => {
    const subject = await insertUser({
        username: 'profile-client',
        email: 'profile-client@example.test',
        role: 'client',
        password: PLACEHOLDER_PASSWORD,
    });
    const token = adminToken();

    const profile = await request('GET', `/api/users/${subject.id}`, { token });
    assert.equal(profile.status, 200);
    assert.equal(
        containsSecret(profile.payload, subject.passwordHash),
        false,
        'user profile API disclosed the stored password hash'
    );

    const updated = await request('PUT', `/api/users/${subject.id}`, {
        token,
        body: { username: 'profile-client-renamed', email: 'profile-client-renamed@example.test' },
    });
    assert.equal(updated.status, 200);
    assert.equal(
        containsSecret(updated.payload, subject.passwordHash),
        false,
        'profile update response disclosed the stored password hash'
    );

    const logs = await request('GET', '/api/activity-logs?limit=50&offset=0', { token });
    assert.equal(logs.status, 200);
    const entry = (logs.payload.data || []).find(
        (log) => log.action === 'updated' && Number(log.target_id) === subject.id
    );
    assert.ok(entry, 'expected a user-updated activity log');
    assert.equal(entry.target_type, 'user');
    assert.equal(usernameOf(entry.old_value), 'profile-client');
    assert.equal(usernameOf(entry.new_value), 'profile-client-renamed');
    assert.equal(
        containsSecret(entry, subject.passwordHash),
        false,
        'profile update activity log disclosed the stored password hash'
    );
});

test('changing a password still leaves the previous hash out of the activity log', async () => {
    const subject = await insertUser({
        username: 'rotate-client',
        email: 'rotate-client@example.test',
        role: 'client',
        password: PLACEHOLDER_PASSWORD,
    });
    const previousHash = subject.passwordHash;
    const token = adminToken();

    const updated = await request('PUT', `/api/users/${subject.id}`, {
        token,
        body: { password: PLACEHOLDER_NEW_PASSWORD },
    });
    assert.equal(updated.status, 200);
    const nextHash = await storedHash(subject.id);
    assert.notEqual(nextHash, previousHash);

    const logs = await request('GET', '/api/activity-logs?limit=50&offset=0', { token });
    assert.equal(logs.status, 200);
    const entry = (logs.payload.data || []).find(
        (log) => log.action === 'updated' && Number(log.target_id) === subject.id
    );
    assert.ok(entry, 'expected a password-change activity log');
    assert.equal(usernameOf(entry.old_value), 'rotate-client');
    assert.equal(usernameOf(entry.new_value), 'rotate-client');
    assert.equal(
        containsSecret(entry, previousHash),
        false,
        'password change activity log disclosed the previous password hash'
    );
    assert.equal(
        containsSecret(entry, nextHash),
        false,
        'password change activity log disclosed the new password hash'
    );
});

test('deleting a user returns that user password hash in the activity log', async () => {
    const subject = await insertUser({
        username: 'deleted-client',
        email: 'deleted-client@example.test',
        role: 'client',
        password: PLACEHOLDER_PASSWORD,
    });
    const token = adminToken();

    const deleted = await request('DELETE', `/api/users/${subject.id}`, { token });
    assert.equal(deleted.status, 200);
    assert.equal(
        containsSecret(deleted.payload, subject.passwordHash),
        false,
        'delete response disclosed the stored password hash'
    );

    const logs = await request('GET', '/api/activity-logs?limit=50&offset=0', { token });
    assert.equal(logs.status, 200);
    const entry = (logs.payload.data || []).find(
        (log) => log.action === 'deleted' && Number(log.target_id) === subject.id
    );
    assert.ok(entry, 'expected a user-deleted activity log');
    assert.equal(entry.target_type, 'user');
    assert.equal(usernameOf(entry.old_value), 'deleted-client');
    assert.equal(entry.new_value, null);
    assert.equal(
        containsSecret(entry, subject.passwordHash),
        false,
        'delete activity log disclosed the stored password hash'
    );
});
