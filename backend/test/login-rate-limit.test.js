/**
 * Spec for the missing login rate limit on POST /api/auth/login and POST /api/users/login.
 *
 * These tests fail while repeated guesses are still accepted. They pass once both routes
 * enforce a per-account limit and a per-source-address limit: after 5 failed attempts,
 * the next attempt is refused with 429 or 423 and does not include a session token,
 * even when the password matches. Unknown emails and wrong passwords must keep the
 * same failure status and message. A first attempt with the matching password, and an
 * attempt from a source that has not exceeded its own limit, must still succeed.
 *
 * Prerequisites: MariaDB on 127.0.0.1:3306, and `sudo mysql` against
 * /run/mysqld/mysqld.sock. The test creates its own database user at runtime.
 *
 * Run: node --test backend/test/login-rate-limit.test.js
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const test = require('node:test');

const backendRoot = path.join(__dirname, '..');
const bcrypt = require(path.join(backendRoot, 'node_modules/bcryptjs'));
const mysql = require(path.join(backendRoot, 'node_modules/mysql2/promise'));

const FAILURE_LIMIT = 5;
const SOURCE_A = '127.0.0.2';
const SOURCE_B = '127.0.0.3';
const SOURCE_C = '127.0.0.4';

const dbPassword = `placeholder-${crypto.randomBytes(18).toString('hex')}`;
const jwtSecret = `placeholder-${crypto.randomBytes(18).toString('hex')}`;

function scrub(text) {
  return String(text).split(dbPassword).join('[placeholder]').split(jwtSecret).join('[placeholder]');
}

function mysqlAdmin(sql) {
  return new Promise((resolve, reject) => {
    execFile(
      'sudo',
      ['mysql', '--socket=/run/mysqld/mysqld.sock', '-e', sql],
      (err, stdout, stderr) => {
        if (err) reject(new Error(scrub(stderr || stdout || err.message)));
        else resolve(stdout);
      }
    );
  });
}

async function appConnection(database) {
  return mysql.createConnection({
    host: '127.0.0.1',
    port: 3306,
    user: 'ticket_rl',
    password: dbPassword,
    database,
    multipleStatements: false,
  });
}

async function ensureSchema(conn) {
  const statements = [
    `CREATE TABLE users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(32) NOT NULL,
      department_id INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE departments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL
    )`,
    `CREATE TABLE tickets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      description TEXT,
      status VARCHAR(32),
      priority VARCHAR(32),
      department_id INT NULL,
      user_id INT NULL,
      assigned_to_user_id INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      closed_at DATETIME NULL
    )`,
    `CREATE TABLE ticket_feedback (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT,
      user_id INT,
      rating INT,
      comment TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE ticket_comments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      ticket_id INT,
      user_id INT,
      comment_text TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE bacar_keys (
      id INT AUTO_INCREMENT PRIMARY KEY,
      device_user VARCHAR(255),
      username VARCHAR(255),
      password VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE activity_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NULL,
      user_username VARCHAR(255) NULL,
      user_role VARCHAR(64) NULL,
      activity_type VARCHAR(64) NULL,
      action_type VARCHAR(64) NULL,
      description TEXT NULL,
      target_type VARCHAR(64) NULL,
      target_id INT NULL,
      old_value LONGTEXT NULL,
      new_value LONGTEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
  ];
  for (const statement of statements) {
    await conn.execute(statement);
  }
}

async function insertUser(conn, { username, email, password, role, departmentId = null }) {
  const passwordHash = await bcrypt.hash(password, 10);
  const [result] = await conn.execute(
    'INSERT INTO users (username, email, password_hash, role, department_id) VALUES (?, ?, ?, ?, ?)',
    [username, email, passwordHash, role, departmentId]
  );
  return result.insertId;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function request({ port, method, requestPath, body, token, localAddress }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        localAddress,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function tokenFrom(res) {
  if (res.json && typeof res.json.token === 'string' && res.json.token.length > 0) return res.json.token;
  if (res.json && res.json.user && typeof res.json.user.token === 'string' && res.json.user.token.length > 0) {
    return res.json.user.token;
  }
  return null;
}

function failureSignature(res) {
  let message = '';
  if (res.json && typeof res.json.message === 'string') {
    message = res.json.message;
  } else {
    const pre = res.text.match(/<pre>([\s\S]*?)<\/pre>/);
    const inner = (pre ? pre[1] : res.text).replace(/<br\s*\/?>/g, '\n');
    message = inner.split('\n')[0].replace(/^Error:\s*/, '').trim();
  }
  return { status: res.status, message };
}

function assertLockedOut(res) {
  const issued = Boolean(tokenFrom(res));
  assert.ok(
    res.status === 429 || res.status === 423,
    `expected 429 or 423 without a session token, got ${res.status}, tokenIssued=${issued}`
  );
  assert.equal(issued, false, `lockout response included a session token (status ${res.status})`);
}

function startServer(port, database) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/app.js'], {
      cwd: backendRoot,
      env: {
        ...process.env,
        PORT: String(port),
        DB_HOST: '127.0.0.1',
        DB_PORT: '3306',
        DB_USER: 'ticket_rl',
        DB_PASSWORD: dbPassword,
        DB_NAME: database,
        JWT_SECRET: jwtSecret,
        JWT_EXPIRES_IN: '1h',
        NODE_ENV: 'development',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(child);
    };
    const onData = (buf) => {
      output += buf.toString();
      if (output.includes('Error al conectar con la base de datos')) {
        finish(new Error(scrub(output).slice(-1000)));
        return;
      }
      if (output.includes('Servidor iniciado') && output.includes('Conectado a la base de datos')) {
        finish();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      finish(new Error(`server exited ${code}: ${scrub(output).slice(-1000)}`));
    });
    setTimeout(() => finish(new Error(`timed out starting server: ${scrub(output).slice(-1000)}`)), 20000);
  });
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function withApp(fn) {
  const database = `ticket_rl_${crypto.randomBytes(4).toString('hex')}`;
  await mysqlAdmin(
    `CREATE DATABASE \`${database}\`; GRANT ALL PRIVILEGES ON \`${database}\`.* TO 'ticket_rl'@'127.0.0.1'; FLUSH PRIVILEGES;`
  );
  const conn = await appConnection(database);
  await ensureSchema(conn);
  const port = await freePort();
  const child = await startServer(port, database);
  try {
    await fn({ conn, port });
  } finally {
    await conn.end();
    await stopServer(child);
    await mysqlAdmin(`DROP DATABASE IF EXISTS \`${database}\`;`);
  }
}

async function login(port, route, email, password, localAddress) {
  return request({
    port,
    method: 'POST',
    requestPath: route,
    localAddress,
    body: { email, password },
  });
}

test.describe('login rate limit', { concurrency: 1 }, () => {
  test.before(async () => {
    await mysqlAdmin(
      `CREATE USER IF NOT EXISTS 'ticket_rl'@'127.0.0.1' IDENTIFIED BY '${dbPassword}'; ALTER USER 'ticket_rl'@'127.0.0.1' IDENTIFIED BY '${dbPassword}';`
    );
  });

  for (const route of ['/api/auth/login', '/api/users/login']) {
    test(`${route} refuses the next guess for an account after ${FAILURE_LIMIT} failures, from a new source address`, async () => {
      const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      const otherPassword = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      await withApp(async ({ conn, port }) => {
        await insertUser(conn, {
          username: 'account-owner',
          email: 'owner@example.test',
          password,
          role: 'client',
        });
        await insertUser(conn, {
          username: 'other-account',
          email: 'other@example.test',
          password: otherPassword,
          role: 'client',
        });

        for (let attempt = 1; attempt <= FAILURE_LIMIT; attempt += 1) {
          const failed = await login(port, route, 'owner@example.test', `placeholder-wrong-${attempt}`, SOURCE_A);
          assert.equal(tokenFrom(failed), null);
          assert.notEqual(failed.status, 429);
          assert.notEqual(failed.status, 423);
        }

        const locked = await login(port, route, 'owner@example.test', password, SOURCE_B);
        assertLockedOut(locked);

        const other = await login(port, route, 'other@example.test', otherPassword, SOURCE_C);
        assert.equal(other.status, 200);
        assert.ok(tokenFrom(other), 'a different account from a fresh source was not signed in');
      });
    });

    test(`${route} refuses the next guess from a source address after ${FAILURE_LIMIT} failures, without locking the account`, async () => {
      const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      await withApp(async ({ conn, port }) => {
        await insertUser(conn, {
          username: 'account-owner',
          email: 'owner@example.test',
          password,
          role: 'client',
        });

        for (let attempt = 1; attempt <= FAILURE_LIMIT; attempt += 1) {
          const failed = await login(
            port,
            route,
            `missing-${attempt}@example.test`,
            `placeholder-wrong-${attempt}`,
            SOURCE_A
          );
          assert.equal(tokenFrom(failed), null);
          assert.notEqual(failed.status, 429);
          assert.notEqual(failed.status, 423);
        }

        const locked = await login(port, route, 'owner@example.test', password, SOURCE_A);
        assertLockedOut(locked);

        const freshSource = await login(port, route, 'owner@example.test', password, SOURCE_B);
        assert.equal(freshSource.status, 200);
        assert.ok(tokenFrom(freshSource), 'the account stayed locked for a source that had not failed');
      });
    });

    test(`${route} uses the same failure status and message for an unknown email and a wrong password`, async () => {
      const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      await withApp(async ({ conn, port }) => {
        await insertUser(conn, {
          username: 'account-owner',
          email: 'owner@example.test',
          password,
          role: 'client',
        });
        const unknown = await login(port, route, 'missing@example.test', `placeholder-wrong`, SOURCE_A);
        const wrong = await login(port, route, 'owner@example.test', `placeholder-wrong`, SOURCE_B);
        assert.equal(tokenFrom(unknown), null);
        assert.equal(tokenFrom(wrong), null);
        assert.equal(unknown.status, 401);
        assert.deepEqual(failureSignature(unknown), failureSignature(wrong));
      });
    });
  }

  test('POST /api/auth/login returns a token that can read and comment on that account ticket', async () => {
    const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
    await withApp(async ({ conn, port }) => {
      const userId = await insertUser(conn, {
        username: 'client-owner',
        email: 'client@example.test',
        password,
        role: 'client',
      });
      await conn.execute('INSERT INTO departments (id, name) VALUES (1, ?)', ['support']);
      const [ticket] = await conn.execute(
        'INSERT INTO tickets (title, description, status, priority, user_id, department_id) VALUES (?, ?, ?, ?, ?, ?)',
        ['client-owned-ticket', 'fixture', 'open', 'medium', userId, 1]
      );
      const signedIn = await login(port, '/api/auth/login', 'client@example.test', password, SOURCE_A);
      assert.equal(signedIn.status, 200);
      const token = tokenFrom(signedIn);
      assert.ok(token);

      const read = await request({
        port,
        method: 'GET',
        requestPath: `/api/tickets/${ticket.insertId}`,
        token,
        localAddress: SOURCE_A,
      });
      assert.equal(read.status, 200);
      assert.equal(read.json && read.json.title, 'client-owned-ticket');

      const comment = await request({
        port,
        method: 'POST',
        requestPath: `/api/tickets/${ticket.insertId}/comments`,
        token,
        localAddress: SOURCE_A,
        body: { comment_text: 'rate-limit-verification-comment' },
      });
      assert.equal(comment.status, 201);
      const [rows] = await conn.execute(
        'SELECT comment_text FROM ticket_comments WHERE ticket_id = ? AND user_id = ?',
        [ticket.insertId, userId]
      );
      assert.equal(rows[0] && rows[0].comment_text, 'rate-limit-verification-comment');
    });
  });

  test('POST /api/users/login returns a token that can read and update that account ticket', async () => {
    const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
    await withApp(async ({ conn, port }) => {
      const userId = await insertUser(conn, {
        username: 'agent-owner',
        email: 'agent@example.test',
        password,
        role: 'agent',
        departmentId: 1,
      });
      await conn.execute('INSERT INTO departments (id, name) VALUES (1, ?)', ['support']);
      const [ticket] = await conn.execute(
        'INSERT INTO tickets (title, description, status, priority, user_id, department_id, assigned_to_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['agent-owned-ticket', 'fixture', 'open', 'medium', userId, 1, userId]
      );
      const signedIn = await login(port, '/api/users/login', 'agent@example.test', password, SOURCE_A);
      assert.equal(signedIn.status, 200);
      const token = tokenFrom(signedIn);
      assert.ok(token);

      const read = await request({
        port,
        method: 'GET',
        requestPath: `/api/tickets/${ticket.insertId}`,
        token,
        localAddress: SOURCE_A,
      });
      assert.equal(read.status, 200);
      assert.equal(read.json && read.json.title, 'agent-owned-ticket');

      const updated = await request({
        port,
        method: 'PUT',
        requestPath: `/api/tickets/${ticket.insertId}`,
        token,
        localAddress: SOURCE_A,
        body: { title: 'agent-changed-ticket' },
      });
      assert.equal(updated.status, 200);
      const [rows] = await conn.execute('SELECT title FROM tickets WHERE id = ?', [ticket.insertId]);
      assert.equal(rows[0] && rows[0].title, 'agent-changed-ticket');
    });
  });

  for (const route of ['/api/auth/login', '/api/users/login']) {
    test(`${route} admin token can read device keys and update another user`, async () => {
      const password = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      const deviceSecret = `placeholder-${crypto.randomBytes(12).toString('hex')}`;
      await withApp(async ({ conn, port }) => {
        await insertUser(conn, {
          username: 'admin-owner',
          email: 'admin@example.test',
          password,
          role: 'admin',
        });
        const otherId = await insertUser(conn, {
          username: 'ordinary-user',
          email: 'ordinary@example.test',
          password: `placeholder-${crypto.randomBytes(12).toString('hex')}`,
          role: 'client',
        });
        await conn.execute(
          'INSERT INTO bacar_keys (device_user, username, password, notes) VALUES (?, ?, ?, ?)',
          ['device-under-test', 'device-login', deviceSecret, 'fixture']
        );

        const signedIn = await login(port, route, 'admin@example.test', password, SOURCE_A);
        assert.equal(signedIn.status, 200);
        const token = tokenFrom(signedIn);
        assert.ok(token);

        const keys = await request({
          port,
          method: 'GET',
          requestPath: '/api/bacar-keys',
          token,
          localAddress: SOURCE_A,
        });
        assert.equal(keys.status, 200);
        const listed = Array.isArray(keys.json) && keys.json.some((row) => row && row.device_user === 'device-under-test');
        assert.equal(listed, true, 'admin token could not read the device-key list');

        const changed = await request({
          port,
          method: 'PUT',
          requestPath: `/api/users/${otherId}`,
          token,
          localAddress: SOURCE_A,
          body: { username: 'renamed-account' },
        });
        assert.equal(changed.status, 200);
        const [rows] = await conn.execute('SELECT username FROM users WHERE id = ?', [otherId]);
        assert.equal(rows[0] && rows[0].username, 'renamed-account');
      });
    });
  }
});
