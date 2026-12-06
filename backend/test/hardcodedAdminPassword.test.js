'use strict';

/**
 * Spec for the hardcoded passwords in the hash-generator scripts.
 *
 * Those scripts assign string literals and hash them with bcrypt. The same
 * literals are sent, as a JSON login body, through the product's login routes.
 * The users come from the committed InnoDB table (users.ibd) and the role
 * labels come from the ENUM order in users.frm. Login then runs the real
 * controller compare (bcryptjs) and, on success, the real auth middleware and
 * the user and ticket routes.
 *
 * This test fails while a literal from those scripts still authenticates a
 * committed account. It passes when those literals are gone, or when none of
 * them still matches a stored password_hash.
 *
 * The literals are read from source at runtime. This file does not contain them.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const BACKEND_ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.join(BACKEND_ROOT, '..');
const PLACEHOLDER_PASSWORD = 'placeholder-not-a-real-secret';

function walkSources(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'mysql_data') {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSources(fullPath, acc);
    } else if (/\.(js|mjs|cjs|ts|tsx)$/.test(entry.name)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

/**
 * Password literals that the repository itself hashes or assigns to a
 * password* binding. Request fields such as req.body.password are not literals.
 */
function hardcodedPasswordLiterals(repoRoot) {
  const literals = [];
  const files = walkSources(repoRoot, []).filter((file) => path.resolve(file) !== path.resolve(__filename));

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const assigned = new Map();
    const assignRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(["'])([^"'\\\n]*)\2/g;
    let match;
    while ((match = assignRe.exec(source))) {
      assigned.set(match[1], { value: match[3], index: match.index });
    }

    const usedByHash = new Set();
    const hashNameRe = /bcrypt\.hash\(\s*([A-Za-z_$][\w$]*)/g;
    while ((match = hashNameRe.exec(source))) {
      usedByHash.add(match[1]);
    }
    const hashLitRe = /bcrypt\.hash\(\s*(["'])([^"'\\\n]*)\1/g;
    while ((match = hashLitRe.exec(source))) {
      literals.push({
        file: path.relative(repoRoot, file),
        name: 'bcrypt.hash',
        line: lineOf(source, match.index),
        value: match[2],
      });
    }

    for (const [name, binding] of assigned) {
      if (!/password/i.test(name) && !usedByHash.has(name)) {
        continue;
      }
      literals.push({
        file: path.relative(repoRoot, file),
        name,
        line: lineOf(source, binding.index),
        value: binding.value,
      });
    }
  }

  return literals;
}

function roleLabelsFromFrm(frmBytes) {
  const labels = [];
  for (const part of frmBytes.toString('latin1').split('\xff')) {
    const label = part.replace(/[^a-z]/g, '');
    if (label === 'client' || label === 'agent' || label === 'admin') {
      labels.push(label);
    }
  }
  return labels;
}

/**
 * Read username, email, password_hash, and role from the committed users table.
 * Variable-length columns are stored in the clustered row as username, email,
 * then the 60-character hash. Their lengths sit in front of the row in reverse
 * order, with the hash length byte 0x3c (60). The byte after the hash is the
 * ENUM index (1-based) into the role labels from users.frm.
 */
function committedUsers(repoRoot) {
  const ibdPath = path.join(repoRoot, 'mysql_data/ticket_system/users.ibd');
  const frmPath = path.join(repoRoot, 'mysql_data/ticket_system/users.frm');
  if (!fs.existsSync(ibdPath) || !fs.existsSync(frmPath)) {
    return [];
  }

  const labels = roleLabelsFromFrm(fs.readFileSync(frmPath));
  if (labels.length !== 3) {
    throw new Error('users.frm role ENUM did not yield client, agent, and admin in definition order');
  }

  const ibd = fs.readFileSync(ibdPath);
  const text = ibd.toString('latin1');
  const hashRe = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g;
  const users = [];
  let hashMatch;
  while ((hashMatch = hashRe.exec(text))) {
    const hashStart = hashMatch.index;
    const passwordHash = hashMatch[0];
    const roleByte = ibd[hashStart + passwordHash.length];
    let parsed = null;

    for (let back = hashStart - 1; back > hashStart - 120 && back >= 2; back--) {
      if (ibd[back] !== 0x3c) {
        continue;
      }
      const emailLen = ibd[back + 1];
      const userLen = ibd[back + 2];
      if (emailLen < 1 || emailLen > 80 || userLen < 1 || userLen > 64) {
        continue;
      }
      const total = emailLen + userLen;
      const blob = text.slice(hashStart - total, hashStart);
      if (blob.length !== total || !blob.includes('@')) {
        continue;
      }
      const username = blob.slice(0, userLen);
      const email = blob.slice(userLen);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        continue;
      }
      parsed = { username, email };
      break;
    }

    if (!parsed) {
      throw new Error('committed users row could not be split into username and email');
    }

    const role = labels[roleByte - 1];
    if (!role) {
      throw new Error('committed users row has a role index outside the frm ENUM');
    }

    users.push({
      id: users.length + 1,
      username: parsed.username,
      email: parsed.email,
      password_hash: passwordHash,
      role,
      department_id: null,
      created_at: null,
      updated_at: null,
    });
  }

  return users;
}

function installDatabaseDouble(users) {
  const dbPath = require.resolve(path.join(BACKEND_ROOT, 'src/config/db.js'));
  const byEmail = new Map(users.map((user) => [user.email, user]));
  const byId = new Map(users.map((user) => [user.id, user]));
  const ticketRow = {
    id: 1,
    title: 'committed-ticket',
    description: 'row visible to an administrator',
    status: 'open',
    priority: 'medium',
    department_id: null,
    department_name: null,
    user_id: 1,
    user_username: 'ticket-owner',
    assigned_to_user_id: null,
    agent_username: null,
    created_at: '2020-01-01',
    updated_at: '2020-01-01',
    closed_at: null,
    feedback_id: null,
    feedback_rating: null,
    feedback_comment: null,
    feedback_created_at: null,
  };

  const pool = {
    async execute(sql) {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (/from users where email = \?/i.test(query)) {
        const user = byEmail.get(arguments[1][0]);
        return [user ? [{ ...user }] : []];
      }
      if (/from users where id = \?/i.test(query)) {
        const user = byId.get(Number(arguments[1][0]));
        return [user ? [{ ...user }] : []];
      }
      if (/^insert into activity_logs/i.test(query) || /^insert /i.test(query)) {
        return [{ insertId: 1 }];
      }
      if (/count\(\*\) as total from tickets/i.test(query)) {
        return [[{ total: 1 }]];
      }
      if (/from tickets t/i.test(query)) {
        return [[{ ...ticketRow }]];
      }
      if (/from users/i.test(query)) {
        return [[...byId.values()].map((user) => ({ ...user }))];
      }
      if (/^update |^delete /i.test(query)) {
        return [{ affectedRows: 1 }];
      }
      const error = new Error('unexpected SQL in the login test double');
      error.sqlHead = query.slice(0, 140);
      throw error;
    },
    async getConnection() {
      throw new Error('the test double must not open a server connection');
    },
  };

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: pool,
  };
}

function sessionFrom(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }
  if (typeof body.token === 'string' && typeof body.role === 'string') {
    return { token: body.token, role: body.role, username: body.username, id: body.id };
  }
  if (body.user && typeof body.user.token === 'string' && typeof body.user.role === 'string') {
    return {
      token: body.user.token,
      role: body.user.role,
      username: body.user.username,
      id: body.user.id,
    };
  }
  return null;
}

function httpRequest(port, { method, requestPath, body, token }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: requestPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (_error) {
            json = null;
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

test(
  'hash-generator password literals must not authenticate committed accounts',
  { timeout: 180000 },
  async () => {
    // Login signs a JWT only after the password compare. These are placeholders
    // so a matching compare can finish the product's token step.
    process.env.JWT_SECRET = 'test-jwt-secret-placeholder';
    process.env.JWT_EXPIRES_IN = '1h';

    const users = committedUsers(REPO_ROOT);
    assert.ok(users.length > 0, 'committed users table had no readable account rows');
    const admin = users.find((user) => user.role === 'admin');
    assert.ok(admin, 'committed users table had no administrator row');

    installDatabaseDouble(users);

    const express = require('express');
    const authRoutes = require('../src/routes/authRoutes');
    const userRoutes = require('../src/routes/userRoutes');
    const ticketRoutes = require('../src/routes/ticketRoutes');
    const app = express();
    // Same mounting as backend/src/app.js: JSON body, then auth, user, and ticket routers.
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use('/api/users', userRoutes);
    app.use('/api/tickets', ticketRoutes);

    const server = await new Promise((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const { port } = server.address();

    const quiet = { log: console.log, error: console.error, info: console.info };
    console.log = () => {};
    console.error = () => {};
    console.info = () => {};

    try {
      const routes = ['/api/auth/login', '/api/users/login'];

      for (const route of routes) {
        const rejected = await httpRequest(port, {
          method: 'POST',
          requestPath: route,
          body: { email: admin.email, password: PLACEHOLDER_PASSWORD },
        });
        assert.notEqual(
          rejected.status,
          200,
          `${route} accepted the placeholder password, so the compare is not the product check`
        );
        assert.equal(sessionFrom(rejected.json), null);
      }

      const literals = hardcodedPasswordLiterals(REPO_ROOT);
      const breaches = [];

      for (const literal of literals) {
        for (const user of users) {
          for (const route of routes) {
            const response = await httpRequest(port, {
              method: 'POST',
              requestPath: route,
              body: { email: user.email, password: literal.value },
            });
            const session = response.status === 200 ? sessionFrom(response.json) : null;
            if (!session) {
              continue;
            }

            const breach = {
              file: literal.file,
              name: literal.name,
              line: literal.line,
              username: user.username,
              role: session.role,
              route,
              usersStatus: null,
              ticketsStatus: null,
              userCount: null,
              ticketCount: null,
            };

            if (session.role === 'admin') {
              const usersResponse = await httpRequest(port, {
                method: 'GET',
                requestPath: '/api/users',
                token: session.token,
              });
              const ticketsResponse = await httpRequest(port, {
                method: 'GET',
                requestPath: '/api/tickets',
                token: session.token,
              });
              breach.usersStatus = usersResponse.status;
              breach.ticketsStatus = ticketsResponse.status;
              breach.userCount = Array.isArray(usersResponse.json && usersResponse.json.data)
                ? usersResponse.json.data.length
                : 0;
              breach.ticketCount = Array.isArray(ticketsResponse.json && ticketsResponse.json.data)
                ? ticketsResponse.json.data.length
                : 0;
            }

            breaches.push(breach);
          }
        }
      }

      const detail = breaches
        .map((breach) => {
          const access =
            breach.role === 'admin'
              ? ` users=${breach.usersStatus}/${breach.userCount} tickets=${breach.ticketsStatus}/${breach.ticketCount}`
              : '';
          return `${breach.file}:${breach.line} ${breach.name} -> ${breach.username} (${breach.role}) via ${breach.route}${access}`;
        })
        .join('; ');

      assert.equal(
        breaches.length,
        0,
        `password literals from the repository authenticated committed accounts: ${detail}`
      );
    } finally {
      console.log = quiet.log;
      console.error = quiet.error;
      console.info = quiet.info;
      await new Promise((resolve) => server.close(resolve));
    }
  }
);
