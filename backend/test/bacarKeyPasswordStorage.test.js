'use strict';

/**
 * Device passwords saved through the Bacar key API must be unreadable from a
 * database copy. An authorized administrator can still read one entry back,
 * and only when the process holds DEVICE_CREDENTIAL_KEY (the application key,
 * which lives outside the database and outside the repository).
 *
 * These tests exercise POST, PUT, GET /api/bacar-keys, and GET /api/bacar-keys/:id
 * through the real router and MySQL. They fail while the password column stores
 * the submitted value.
 *
 * Not executed here: the React screens that render list rows
 * (frontend/src/components/BacarKeys/BacarKeys.tsx,
 * frontend/src/pages/AdminBacarKeysPage.tsx,
 * frontend/src/components/BacarKeys/BacarKeyEditModal.tsx). They display the
 * list and detail payloads covered below. Delete does not persist a password.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const PLACEHOLDER_DB_PASSWORD = 'placeholder-db-password';
const PLACEHOLDER_JWT_SECRET = 'placeholder-jwt-secret';
const VAULT_KEY = 'placeholder-device-credential-key';
const OTHER_VAULT_KEY = 'placeholder-device-credential-key-other';
const DEVICE_PASSWORD = 'placeholder-device-password';
const UPDATED_DEVICE_PASSWORD = 'placeholder-device-password-updated';

const DB_NAME = 'ticket_bacar_test';
const backendRoot = path.resolve(__dirname, '..');
const primaryPort = 43121;
const otherKeyPort = 43122;

let pool;
let adminToken;
let primaryServer;
let otherKeyServer;

function trivialEncodings(secret) {
    return [
        secret,
        Buffer.from(secret, 'utf8').toString('base64'),
        Buffer.from(secret, 'utf8').toString('base64url'),
        Buffer.from(secret, 'utf8').toString('hex'),
        encodeURIComponent(secret),
        secret.split('').reverse().join(''),
    ];
}

function valueRevealsSecret(value, secret) {
    if (value == null) {
        return false;
    }
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
    return trivialEncodings(secret).some((form) => form.length > 0 && text.includes(form));
}

function bodyRevealsSecret(body, secret) {
    return valueRevealsSecret(body, secret);
}

function startServer(port, vaultKey) {
    const child = spawn(process.execPath, ['src/app.js'], {
        cwd: backendRoot,
        env: {
            ...process.env,
            PORT: String(port),
            DB_HOST: '127.0.0.1',
            DB_PORT: '3306',
            DB_USER: 'bacar_test',
            DB_PASSWORD: PLACEHOLDER_DB_PASSWORD,
            DB_NAME,
            JWT_SECRET: PLACEHOLDER_JWT_SECRET,
            DEVICE_CREDENTIAL_KEY: vaultKey,
            NODE_ENV: 'test',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    const capture = (chunk) => {
        logs += chunk.toString();
        if (logs.length > 12000) {
            logs = logs.slice(-12000);
        }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.startupLogs = () => logs;
    return child;
}

async function waitForServer(port, child) {
    const deadline = Date.now() + 20000;
    let lastError = 'no response';
    while (Date.now() < deadline) {
        if (child.exitCode != null) {
            throw new Error(`API process exited with ${child.exitCode}\n${child.startupLogs()}`);
        }
        try {
            const response = await fetch(`http://127.0.0.1:${port}/`);
            if (response.ok) {
                return;
            }
            lastError = `status ${response.status}`;
        } catch (error) {
            lastError = error.message;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`API did not listen on ${port}: ${lastError}\n${child.startupLogs()}`);
}

function stopServer(child) {
    if (!child || child.killed || child.exitCode != null) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
        }, 3000);
        child.once('exit', () => {
            clearTimeout(timer);
            resolve();
        });
        child.kill('SIGTERM');
    });
}

async function api(port, method, urlPath, token, payload) {
    const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const text = await response.text();
    return { status: response.status, text };
}

async function databaseRevealsSecret(secret) {
    const [tables] = await pool.query('SHOW TABLES');
    if (tables.length === 0) {
        return null;
    }
    const tableKey = Object.keys(tables[0])[0];
    for (const tableRow of tables) {
        const table = tableRow[tableKey];
        const [columns] = await pool.query(`SHOW COLUMNS FROM \`${table}\``);
        const textColumns = columns
            .filter((column) => /char|text|blob|json|binary/i.test(column.Type))
            .map((column) => column.Field);
        if (textColumns.length === 0) {
            continue;
        }
        const selected = textColumns.map((column) => `\`${column}\``).join(', ');
        const [rows] = await pool.query(`SELECT ${selected} FROM \`${table}\``);
        for (const row of rows) {
            for (const column of textColumns) {
                if (valueRevealsSecret(row[column], secret)) {
                    return `${table}.${column}`;
                }
            }
        }
    }
    return null;
}

async function createDeviceKey(password, deviceUser, username) {
    const created = await api(primaryPort, 'POST', '/api/bacar-keys', adminToken, {
        device_user: deviceUser,
        username,
        password,
        notes: 'fixture-note',
    });
    assert.equal(created.status, 201, `create failed: ${created.status}`);
    const payload = JSON.parse(created.text);
    assert.ok(payload.keyId, 'create did not return keyId');
    return payload.keyId;
}

describe('Bacar device passwords at rest', () => {
    before(async () => {
        pool = await mysql.createPool({
            host: '127.0.0.1',
            port: 3306,
            user: 'bacar_test',
            password: PLACEHOLDER_DB_PASSWORD,
            database: DB_NAME,
        });

        await pool.query('DROP TABLE IF EXISTS activity_logs');
        await pool.query('DROP TABLE IF EXISTS bacar_keys');
        await pool.query('DROP TABLE IF EXISTS users');
        await pool.query(`
            CREATE TABLE users (
                id INT AUTO_INCREMENT PRIMARY KEY,
                username VARCHAR(255) NOT NULL,
                email VARCHAR(255) NOT NULL,
                password_hash VARCHAR(255) NULL,
                role VARCHAR(50) NOT NULL,
                department_id INT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE bacar_keys (
                id INT AUTO_INCREMENT PRIMARY KEY,
                device_user VARCHAR(255) NOT NULL,
                username VARCHAR(255) NOT NULL,
                password TEXT NOT NULL,
                notes TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE activity_logs (
                id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NULL,
                user_username VARCHAR(255) NULL,
                user_role VARCHAR(50) NULL,
                activity_type VARCHAR(50) NULL,
                action_type VARCHAR(50) NULL,
                description TEXT NULL,
                target_type VARCHAR(50) NULL,
                target_id INT NULL,
                old_value TEXT NULL,
                new_value TEXT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        const [inserted] = await pool.query(
            'INSERT INTO users (username, email, role) VALUES (?, ?, ?)',
            ['admin-fixture', 'admin-fixture@example.com', 'admin']
        );
        adminToken = jwt.sign({ id: inserted.insertId }, PLACEHOLDER_JWT_SECRET, { expiresIn: '1h' });

        primaryServer = startServer(primaryPort, VAULT_KEY);
        otherKeyServer = startServer(otherKeyPort, OTHER_VAULT_KEY);
        await waitForServer(primaryPort, primaryServer);
        await waitForServer(otherKeyPort, otherKeyServer);
    });

    after(async () => {
        await stopServer(primaryServer);
        await stopServer(otherKeyServer);
        if (pool) {
            await pool.end();
        }
    });

    it('POST /api/bacar-keys does not leave the device password readable in the database', async () => {
        const keyId = await createDeviceKey(DEVICE_PASSWORD, 'device-fixture', 'user-fixture');
        const [rows] = await pool.query(
            'SELECT id, device_user, username, password, notes FROM bacar_keys WHERE id = ?',
            [keyId]
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].device_user, 'device-fixture');
        assert.equal(rows[0].username, 'user-fixture');
        assert.equal(rows[0].notes, 'fixture-note');
        assert.equal(
            valueRevealsSecret(rows[0].password, DEVICE_PASSWORD),
            false,
            'bacar_keys.password is readable from a database copy'
        );

        const leakedAt = await databaseRevealsSecret(DEVICE_PASSWORD);
        assert.equal(leakedAt, null, `database copy reveals the device password at ${leakedAt}`);

        await pool.query(
            'UPDATE bacar_keys SET device_user = ?, username = ?, notes = NULL WHERE id = ?',
            ['replaced-device', 'replaced-user', keyId]
        );
        const detail = await api(primaryPort, 'GET', `/api/bacar-keys/${keyId}`, adminToken);
        assert.equal(detail.status, 200, `detail failed: ${detail.status}`);
        const detailBody = JSON.parse(detail.text);
        assert.equal(
            detailBody.password === DEVICE_PASSWORD,
            true,
            'opening one key with the external vault key did not return the device password'
        );
        assert.equal(detailBody.device_user, 'replaced-device');
    });

    it('GET /api/bacar-keys does not return the device password in the list', async () => {
        await createDeviceKey(DEVICE_PASSWORD, 'list-device-fixture', 'list-user-fixture');
        const list = await api(primaryPort, 'GET', '/api/bacar-keys', adminToken);
        assert.equal(list.status, 200, `list failed: ${list.status}`);
        const parsed = JSON.parse(list.text);
        assert.ok(Array.isArray(parsed));
        assert.ok(parsed.some((row) => row.device_user === 'list-device-fixture'));
        assert.equal(
            bodyRevealsSecret(list.text, DEVICE_PASSWORD),
            false,
            'GET /api/bacar-keys returned the device password'
        );
    });

    it('GET /api/bacar-keys/:id returns the device password only for the external vault key', async () => {
        const keyId = await createDeviceKey(DEVICE_PASSWORD, 'detail-device-fixture', 'detail-user-fixture');

        const withKey = await api(primaryPort, 'GET', `/api/bacar-keys/${keyId}`, adminToken);
        assert.equal(withKey.status, 200, `detail failed: ${withKey.status}`);
        const withKeyBody = JSON.parse(withKey.text);
        assert.equal(
            withKeyBody.password === DEVICE_PASSWORD,
            true,
            'opening one key with the external vault key did not return the device password'
        );

        const withoutKey = await api(otherKeyPort, 'GET', `/api/bacar-keys/${keyId}`, adminToken);
        assert.equal(
            bodyRevealsSecret(withoutKey.text, DEVICE_PASSWORD),
            false,
            'GET /api/bacar-keys/:id returned the device password without the matching external vault key'
        );
    });

    it('PUT /api/bacar-keys/:id does not leave the replacement device password readable in the database or the list', async () => {
        const keyId = await createDeviceKey(DEVICE_PASSWORD, 'update-device-fixture', 'update-user-fixture');
        const updated = await api(primaryPort, 'PUT', `/api/bacar-keys/${keyId}`, adminToken, {
            device_user: 'update-device-fixture',
            username: 'update-user-renamed',
            password: UPDATED_DEVICE_PASSWORD,
            notes: 'fixture-note-updated',
        });
        assert.equal(updated.status, 200, `update failed: ${updated.status}`);

        const [rows] = await pool.query(
            'SELECT device_user, username, password, notes FROM bacar_keys WHERE id = ?',
            [keyId]
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].username, 'update-user-renamed');
        assert.equal(rows[0].notes, 'fixture-note-updated');
        assert.equal(
            valueRevealsSecret(rows[0].password, UPDATED_DEVICE_PASSWORD),
            false,
            'bacar_keys.password still holds the replacement device password in the clear'
        );
        assert.equal(
            valueRevealsSecret(rows[0].password, DEVICE_PASSWORD),
            false,
            'bacar_keys.password still holds the original device password in the clear'
        );

        const leakedAt = await databaseRevealsSecret(UPDATED_DEVICE_PASSWORD);
        assert.equal(leakedAt, null, `database copy reveals the replacement device password at ${leakedAt}`);

        const list = await api(primaryPort, 'GET', '/api/bacar-keys', adminToken);
        assert.equal(list.status, 200, `list failed: ${list.status}`);
        assert.equal(
            bodyRevealsSecret(list.text, UPDATED_DEVICE_PASSWORD),
            false,
            'GET /api/bacar-keys returned the replacement device password'
        );

        const detail = await api(primaryPort, 'GET', `/api/bacar-keys/${keyId}`, adminToken);
        assert.equal(detail.status, 200, `detail failed: ${detail.status}`);
        const detailBody = JSON.parse(detail.text);
        assert.equal(
            detailBody.password === UPDATED_DEVICE_PASSWORD,
            true,
            'opening the updated key with the external vault key did not return the replacement device password'
        );
        assert.equal(detailBody.username, 'update-user-renamed');

        const withoutKey = await api(otherKeyPort, 'GET', `/api/bacar-keys/${keyId}`, adminToken);
        assert.equal(
            bodyRevealsSecret(withoutKey.text, UPDATED_DEVICE_PASSWORD),
            false,
            'GET /api/bacar-keys/:id returned the replacement device password without the matching external vault key'
        );
    });
});
