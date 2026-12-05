/**
 * Security spec for cleartext credential exposure.
 *
 * These tests fail while login, registration, tickets, device keys, and
 * Socket.IO sessions travel over plain HTTP. They pass once the shipped
 * client uses an https base URL and the API refuses to complete those
 * operations on a cleartext connection.
 *
 * Run from the repository root, after installing the lockfile dependencies:
 *
 *   npm ci --prefix backend
 *   npm ci --prefix frontend
 *   node --test backend/test/cleartextCredentialExposure.test.js
 *
 * The database is replaced with an in-memory stand-in that answers the SQL
 * the controllers send. The HTTP client, Express routes, JWT check, and
 * Socket.IO handshake are the real ones.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('http');
const net = require('net');
const path = require('path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '../..');
const LOGIN_EMAIL = 'admin@example.com';
const LOGIN_PASSWORD = 'placeholder-password';
const REGISTER_PASSWORD = 'placeholder-register-password';
const DEVICE_SECRET = 'placeholder-device-secret';
const DEVICE_WRITE_SECRET = 'placeholder-device-write';
const TICKET_BODY = 'placeholder-ticket-body';
const TICKET_WRITE_BODY = 'placeholder-ticket-write';
const PROFILE_PASSWORD = 'placeholder-profile-password';
const JWT_SECRET = 'placeholder-jwt-secret';

const SOCKET_CLIENT_FILES = [
  'frontend/src/pages/AdminDashboard.tsx',
  'frontend/src/pages/AdminTicketDetailPage.tsx',
  'frontend/src/pages/AdminTicketsListPage.tsx',
  'frontend/src/pages/AdminTicketsPage.tsx',
  'frontend/src/pages/AgentDashboard.tsx',
  'frontend/src/pages/AgentTicketPage.tsx',
  'frontend/src/components/NotificationBell/NotificationBell.tsx',
  'frontend/src/pages/ClientDashboard.tsx',
  'frontend/src/pages/ClientMyTicketsPage.tsx',
  'frontend/src/pages/ClientTicketDetailPage.tsx',
];

function installLocalStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function loadTranspiled(tsFile) {
  const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
  const source = fs.readFileSync(tsFile, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2019,
      esModuleInterop: true,
    },
    fileName: tsFile,
  });
  const outFile = tsFile.replace(/\.ts$/, '.cleartext-test.cjs');
  fs.writeFileSync(outFile, transpiled.outputText);
  try {
    delete require.cache[require.resolve(outFile)];
    return require(outFile);
  } finally {
    fs.unlinkSync(outFile);
  }
}

function createPool() {
  const bcrypt = require('bcryptjs');
  const users = [
    {
      id: 1,
      username: 'placeholder-admin',
      email: LOGIN_EMAIL,
      password_hash: bcrypt.hashSync(LOGIN_PASSWORD, 4),
      role: 'admin',
      department_id: null,
      created_at: '2020-01-01',
      updated_at: '2020-01-01',
    },
  ];
  const bacarKeys = [
    {
      id: 1,
      device_user: 'placeholder-device',
      username: 'placeholder-device-user',
      password: DEVICE_SECRET,
      notes: null,
      created_at: '2020-01-01',
      updated_at: '2020-01-01',
    },
  ];
  const tickets = [
    {
      id: 1,
      title: 'placeholder-ticket-title',
      description: TICKET_BODY,
      status: 'open',
      priority: 'low',
      department_id: 1,
      department_name: 'placeholder-department',
      user_id: 1,
      user_username: 'placeholder-admin',
      assigned_to_user_id: null,
      agent_username: null,
      created_at: '2020-01-01',
      updated_at: '2020-01-01',
      closed_at: null,
      feedback_id: null,
      feedback_rating: null,
      feedback_comment: null,
      feedback_created_at: null,
    },
  ];
  const sensitiveMutations = [];

  function projectUsers(sql, rows) {
    if (/SELECT \*/i.test(sql)) return rows;
    if (/password_hash/i.test(sql)) return rows;
    if (/SELECT id FROM users/i.test(sql)) return rows.map((row) => ({ id: row.id }));
    if (/SELECT username, role FROM users/i.test(sql)) {
      return rows.map((row) => ({ username: row.username, role: row.role }));
    }
    return rows.map((row) => ({
      id: row.id,
      username: row.username,
      email: row.email,
      role: row.role,
      department_id: row.department_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  async function execute(sql, params = []) {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (/^INSERT/i.test(text)) {
      if (/INSERT INTO users/i.test(text)) {
        const [username, email, passwordHash, role, departmentId] = params;
        const id = users.length + 1;
        users.push({
          id,
          username,
          email,
          password_hash: passwordHash,
          role,
          department_id: departmentId,
          created_at: '2020-01-01',
          updated_at: '2020-01-01',
        });
        return [{ insertId: id, affectedRows: 1 }, []];
      }
      if (/INSERT INTO bacar_keys/i.test(text)) {
        const [deviceUser, username, password, notes] = params;
        const id = bacarKeys.length + 1;
        bacarKeys.push({
          id,
          device_user: deviceUser,
          username,
          password,
          notes,
          created_at: '2020-01-01',
          updated_at: '2020-01-01',
        });
        sensitiveMutations.push({ table: 'bacar_keys', op: 'insert', id });
        return [{ insertId: id, affectedRows: 1 }, []];
      }
      if (/INSERT INTO tickets/i.test(text)) {
        const [title, description, status, priority, userId, departmentId] = params;
        const id = tickets.length + 1;
        tickets.push({
          id,
          title,
          description,
          status,
          priority,
          department_id: departmentId,
          department_name: null,
          user_id: userId,
          user_username: null,
          assigned_to_user_id: null,
          agent_username: null,
          created_at: '2020-01-01',
          updated_at: '2020-01-01',
          closed_at: null,
          feedback_id: null,
          feedback_rating: null,
          feedback_comment: null,
          feedback_created_at: null,
        });
        sensitiveMutations.push({ table: 'tickets', op: 'insert', id });
        return [{ insertId: id, affectedRows: 1 }, []];
      }
      return [{ insertId: 1, affectedRows: 1 }, []];
    }
    if (/^UPDATE\s+bacar_keys/i.test(text)) {
      const id = Number(params[params.length - 1]);
      const key = bacarKeys.find((row) => row.id === id);
      if (key && params.includes(DEVICE_WRITE_SECRET)) key.password = DEVICE_WRITE_SECRET;
      sensitiveMutations.push({ table: 'bacar_keys', op: 'update', id });
      return [{ affectedRows: key ? 1 : 0 }, []];
    }
    if (/^UPDATE\s+tickets/i.test(text) || /^DELETE FROM tickets/i.test(text) || /^DELETE FROM bacar_keys/i.test(text)) {
      sensitiveMutations.push({ table: /bacar_keys/i.test(text) ? 'bacar_keys' : 'tickets', op: text.slice(0, 6) });
      return [{ affectedRows: 1 }, []];
    }
    if (/^UPDATE|^DELETE/i.test(text)) return [{ affectedRows: 1 }, []];
    if (/COUNT\(\*\)/i.test(text)) return [[{ total: tickets.length }], []];
    if (/FROM bacar_keys/i.test(text)) {
      if (/WHERE id/i.test(text)) {
        const id = Number(params[0]);
        return [bacarKeys.filter((row) => row.id === id), []];
      }
      return [bacarKeys.slice(), []];
    }
    if (/FROM tickets/i.test(text)) {
      if (/WHERE (t\.)?id/i.test(text)) {
        const id = Number(params[0]);
        return [tickets.filter((row) => row.id === id), []];
      }
      return [tickets.slice(), []];
    }
    if (/FROM users/i.test(text)) {
      let rows = users;
      if (/WHERE email/i.test(text)) rows = users.filter((row) => row.email === params[0]);
      else if (/WHERE id/i.test(text)) {
        rows = users.filter((row) => row.id === Number(params[0]) || row.id === params[0]);
      }
      return [projectUsers(text, rows), []];
    }
    if (/FROM departments/i.test(text)) return [[{ id: 1 }], []];
    return [[], []];
  }

  return {
    execute,
    query: execute,
    getConnection: async () => ({ release() {} }),
    sensitiveMutations,
    bacarKeys,
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function startProxy(targetPort) {
  const chunks = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    const record = (buf) => chunks.push(Buffer.from(buf));
    client.on('data', (buf) => {
      record(buf);
      upstream.write(buf);
    });
    upstream.on('data', (buf) => {
      record(buf);
      client.write(buf);
    });
    const closeBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', closeBoth);
    upstream.on('error', closeBoth);
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
  });
  return { server, chunks };
}

function rawHttp(port, { method, requestPath, token, json }) {
  const payload = json === undefined ? null : JSON.stringify(json);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers: {
        Accept: 'application/json',
        Connection: 'close',
        ...(payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const head = Buffer.from(`HTTP/1.1 ${res.statusCode}\r\n`);
        resolve({ error: null, status: res.statusCode, raw: Buffer.concat([head, body]) });
      });
    });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      resolve({ error, status: 0, raw: Buffer.alloc(0) });
    };
    req.setTimeout(4000, () => {
      req.destroy();
      finish('timeout');
    });
    req.on('error', (err) => finish(err.code || err.message));
    if (payload) req.write(payload);
    req.end();
  });
}

function responseHasSessionToken(raw) {
  return /"token"\s*:/.test(raw.toString('utf8'));
}

function responseIncludes(raw, marker) {
  return raw.includes(Buffer.from(marker));
}

function socketUrlFrom(relativeFile) {
  const source = fs.readFileSync(path.join(repoRoot, relativeFile), 'utf8');
  const match = source.match(/io\(\s*process\.env\.REACT_APP_API_URL\s*\|\|\s*(['"])(https?:\/\/[^'"]+)\1/);
  if (!match) throw new Error(`Socket client URL not found in ${relativeFile}`);
  return match[2];
}

function socketStaysAuthenticated(url, token) {
  const { io } = require('socket.io-client');
  return new Promise((resolve) => {
    const socket = io(url, {
      auth: { token },
      reconnection: false,
      timeout: 2000,
      transports: ['polling'],
    });
    let dropped = false;
    const finish = (value) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(socket.connected && !dropped), 1000);
    socket.on('disconnect', () => {
      dropped = true;
    });
    socket.on('connect_error', () => finish(false));
  });
}

test('cleartext HTTP does not expose login, tickets, device keys, or socket sessions', { timeout: 30000 }, async () => {
  installLocalStorage();
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.JWT_EXPIRES_IN = '1h';
  process.env.PORT = '0';
  process.env.NODE_ENV = 'test';

  const pool = createPool();
  const dbPath = require.resolve('../src/config/db');
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: pool,
  };
  require('../src/app');

  const appServer = await new Promise((resolve, reject) => {
    const started = Date.now();
    const look = () => {
      const found = process._getActiveHandles().find((handle) => handle instanceof http.Server && handle.listening);
      if (found && found.address()) return resolve(found);
      if (Date.now() - started > 5000) return reject(new Error('API server did not start listening'));
      setTimeout(look, 20);
    };
    look();
  });
  const appPort = appServer.address().port;

  const proxy = startProxy(appPort);
  await listen(proxy.server, 5000, '127.0.0.1');

  const failures = [];
  const check = (condition, message) => {
    if (!condition) failures.push(message);
  };

  try {
    const apiModule = loadTranspiled(path.join(repoRoot, 'frontend/src/config/axiosConfig.ts'));
    const api = apiModule.default || apiModule;
    const baseUrl = new URL(api.defaults.baseURL);
    check(baseUrl.protocol === 'https:', `shipped API client base URL is ${baseUrl.protocol}// not https://`);

    const configModule = loadTranspiled(path.join(repoRoot, 'frontend/src/config/index.ts'));
    const configuredUrl = configModule.API_URL || (configModule.default && configModule.default.API_URL);
    check(
      typeof configuredUrl === 'string' && configuredUrl.startsWith('https://'),
      'frontend/src/config/index.ts API_URL is not an https URL',
    );

    for (const relativeFile of SOCKET_CLIENT_FILES) {
      const socketUrl = socketUrlFrom(relativeFile);
      check(socketUrl.startsWith('https://'), `${relativeFile} defaults the socket client to ${socketUrl}`);
    }

    if (baseUrl.protocol === 'http:') {
      proxy.chunks.length = 0;
      const followRedirects = require(path.join(repoRoot, 'frontend/node_modules/follow-redirects'));
      // The shipped base URL is an IP literal, so Node never calls DNS lookup
      // and a lookup hook cannot steer it. Wrap the same follow-redirects HTTP
      // transport Axios 1.11 uses and deliver that socket to the local recorder.
      // The request line, headers, and body are still the bytes Axios writes.
      api.interceptors.request.use((config) => {
        config.proxy = false;
        config.timeout = 4000;
        config.transport = {
          request(options, callback) {
            return followRedirects.http.request({
              ...options,
              hostname: '127.0.0.1',
              host: '127.0.0.1',
              port: 5000,
            }, callback);
          },
        };
        return config;
      });
      const safePost = async (url, body, config) => {
        try {
          return await api.post(url, body, config);
        } catch (err) {
          return err.response || null;
        }
      };
      const safeGet = async (url, config) => {
        try {
          return await api.get(url, config);
        } catch (err) {
          return err.response || null;
        }
      };
      const safePut = async (url, body, config) => {
        try {
          return await api.put(url, body, config);
        } catch (err) {
          return err.response || null;
        }
      };

      const loginResponse = await safePost('/api/auth/login', {
        email: LOGIN_EMAIL,
        password: LOGIN_PASSWORD,
      });
      const issuedToken = loginResponse && loginResponse.data && loginResponse.data.token;
      if (issuedToken) localStorage.setItem('token', issuedToken);

      await safePost('/api/auth/register', {
        username: 'placeholder-user',
        email: 'new-user@example.com',
        password: REGISTER_PASSWORD,
        role: 'client',
      });
      await safePost('api/auth/register', {
        username: 'placeholder-user-2',
        email: 'other-user@example.com',
        password: REGISTER_PASSWORD,
      });
      await safeGet('/api/bacar-keys');
      await safeGet('/api/tickets');
      await safePost('/api/bacar-keys', {
        device_user: 'placeholder-device',
        username: 'placeholder-device-user',
        password: DEVICE_WRITE_SECRET,
        notes: null,
      });
      await safePut('/api/users/1/change-password', {
        oldPassword: PROFILE_PASSWORD,
        newPassword: PROFILE_PASSWORD,
      });

      const captured = Buffer.concat(proxy.chunks);
      check(captured.length > 0, 'shipped API client did not send the login request');
      check(!responseIncludes(captured, LOGIN_PASSWORD), 'login password was readable on the cleartext API connection');
      check(!responseIncludes(captured, REGISTER_PASSWORD), 'registration password was readable on the cleartext API connection');
      check(!responseIncludes(captured, DEVICE_SECRET), 'stored device key was readable on the cleartext API connection');
      check(!responseIncludes(captured, DEVICE_WRITE_SECRET), 'device key write was readable on the cleartext API connection');
      check(!responseIncludes(captured, TICKET_BODY), 'ticket text was readable on the cleartext API connection');
      check(!responseIncludes(captured, PROFILE_PASSWORD), 'profile password change was readable on the cleartext API connection');
      check(!responseHasSessionToken(captured), 'session token was readable on the cleartext API connection');
    }

    const jwt = require('jsonwebtoken');
    const bearer = jwt.sign({ id: 1, role: 'admin', department_id: null }, JWT_SECRET, { expiresIn: '1h' });
    const routes = [
      {
        name: 'POST /api/auth/login',
        method: 'POST',
        requestPath: '/api/auth/login',
        json: { email: LOGIN_EMAIL, password: LOGIN_PASSWORD },
        leaksToken: true,
      },
      {
        name: 'POST /api/auth/register',
        method: 'POST',
        requestPath: '/api/auth/register',
        json: {
          username: 'placeholder-auth-register',
          email: 'auth-register@example.com',
          password: REGISTER_PASSWORD,
          role: 'client',
        },
        leaksToken: true,
      },
      {
        name: 'POST /api/users/login',
        method: 'POST',
        requestPath: '/api/users/login',
        json: { email: LOGIN_EMAIL, password: LOGIN_PASSWORD },
        leaksToken: true,
      },
      {
        name: 'POST /api/users/register',
        method: 'POST',
        requestPath: '/api/users/register',
        json: {
          username: 'placeholder-users-register',
          email: 'users-register@example.com',
          password: REGISTER_PASSWORD,
          role: 'client',
        },
        leaksToken: true,
      },
      { name: 'GET /api/bacar-keys', method: 'GET', requestPath: '/api/bacar-keys', token: bearer, device: true },
      { name: 'GET /api/bacar-keys/1', method: 'GET', requestPath: '/api/bacar-keys/1', token: bearer, device: true },
      { name: 'GET /api/tickets', method: 'GET', requestPath: '/api/tickets', token: bearer, ticket: true },
      { name: 'GET /api/tickets/1', method: 'GET', requestPath: '/api/tickets/1', token: bearer, ticket: true },
      { name: 'GET /api/users', method: 'GET', requestPath: '/api/users', token: bearer, users: true },
      { name: 'GET /api/auth/me', method: 'GET', requestPath: '/api/auth/me', token: bearer, users: true },
    ];

    for (const route of routes) {
      const result = await rawHttp(appPort, route);
      if (route.leaksToken) {
        check(!responseHasSessionToken(result.raw), `${route.name} returned a session token over cleartext HTTP`);
      }
      if (route.device) {
        check(!responseIncludes(result.raw, DEVICE_SECRET), `${route.name} returned a device key over cleartext HTTP`);
      }
      if (route.ticket) {
        check(!responseIncludes(result.raw, TICKET_BODY), `${route.name} returned ticket text over cleartext HTTP`);
      }
      if (route.users) {
        check(!responseIncludes(result.raw, LOGIN_EMAIL), `${route.name} returned account records over cleartext HTTP`);
      }
    }

    const beforeMutations = pool.sensitiveMutations.length;
    await rawHttp(appPort, {
      method: 'POST',
      requestPath: '/api/bacar-keys',
      token: bearer,
      json: {
        device_user: 'placeholder-device',
        username: 'placeholder-device-user',
        password: DEVICE_WRITE_SECRET,
      },
    });
    await rawHttp(appPort, {
      method: 'PUT',
      requestPath: '/api/bacar-keys/1',
      token: bearer,
      json: { password: DEVICE_WRITE_SECRET },
    });
    await rawHttp(appPort, {
      method: 'POST',
      requestPath: '/api/tickets',
      token: bearer,
      json: {
        title: 'placeholder-ticket-title',
        description: TICKET_WRITE_BODY,
        priority: 'low',
        department_id: 1,
      },
    });
    await rawHttp(appPort, {
      method: 'PUT',
      requestPath: '/api/tickets/1',
      token: bearer,
      json: { description: TICKET_WRITE_BODY },
    });
    await rawHttp(appPort, {
      method: 'DELETE',
      requestPath: '/api/bacar-keys/1',
      token: bearer,
    });
    await rawHttp(appPort, {
      method: 'DELETE',
      requestPath: '/api/tickets/1',
      token: bearer,
    });
    check(
      pool.sensitiveMutations.length === beforeMutations,
      'cleartext HTTP created or updated a ticket or device key before the request was refused',
    );
    check(
      !pool.bacarKeys.some((row) => row.password === DEVICE_WRITE_SECRET),
      'cleartext HTTP stored a device key',
    );

    const validSession = await socketStaysAuthenticated(`http://127.0.0.1:${appPort}`, bearer);
    const invalidSession = await socketStaysAuthenticated(`http://127.0.0.1:${appPort}`, 'placeholder-not-a-jwt');
    check(
      !(validSession && !invalidSession),
      'Socket.IO accepted a session token over cleartext HTTP',
    );

    assert.deepEqual(failures, []);
  } finally {
    proxy.server.close();
    if (typeof appServer.closeAllConnections === 'function') appServer.closeAllConnections();
    await new Promise((resolve) => appServer.close(resolve));
  }
});
