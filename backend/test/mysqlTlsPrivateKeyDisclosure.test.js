'use strict';

/**
 * Spec for committed MySQL TLS private keys.
 *
 * These tests fail while the repository tracks an unencrypted private key
 * that matches the bundled MySQL certificates or the RSA password-exchange
 * key. They pass once those private keys are no longer tracked.
 *
 * Run from the repository root:
 *   node --test backend/test/mysqlTlsPrivateKeyDisclosure.test.js
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..', '..');
const SCRAMBLE_LENGTH = 20;
const PLACEHOLDER_PASSWORD = 'placeholder-not-a-secret';

function dashArmored(label) {
  const dash = '-'.repeat(5);
  return `${dash}BEGIN ${label}${dash}`;
}

function privateKeyMarkers() {
  return [
    dashArmored('RSA PRIVATE KEY'),
    dashArmored('PRIVATE KEY'),
    dashArmored('ENCRYPTED PRIVATE KEY'),
    dashArmored('EC PRIVATE KEY'),
  ];
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return out.split('\0').filter(Boolean);
}

function readTracked(relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath));
}

function containsPrivateKeyMarker(bytes) {
  const text = bytes.toString('utf8');
  return privateKeyMarkers().some((marker) => text.includes(marker));
}

function trackedPrivateKeyPaths() {
  return trackedFiles().filter((relPath) => {
    const abs = path.join(repoRoot, relPath);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (err) {
      return false;
    }
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    return containsPrivateKeyMarker(readTracked(relPath));
  });
}

function openssl(args, input) {
  return execFileSync('openssl', args, {
    cwd: repoRoot,
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function opensslOk(args, input) {
  try {
    return openssl(args, input);
  } catch (err) {
    return null;
  }
}

function publicKeyFromPrivate(relPath) {
  const abs = path.join(repoRoot, relPath);
  return opensslOk(['pkey', '-in', abs, '-pubout']);
}

function publicKeyFromCert(relPath) {
  const abs = path.join(repoRoot, relPath);
  return opensslOk(['x509', '-in', abs, '-pubkey', '-noout']);
}

function publicKeyFromSubjectPublicKey(relPath) {
  const abs = path.join(repoRoot, relPath);
  const bytes = readTracked(relPath);
  if (!bytes.toString('utf8').includes(dashArmored('PUBLIC KEY'))) return null;
  return opensslOk(['pkey', '-pubin', '-in', abs, '-pubout']);
}

function fingerprint(pem) {
  if (!pem) return null;
  return crypto.createHash('sha256').update(pem).digest('hex');
}

function trackedCertificates() {
  return trackedFiles().filter((relPath) => {
    if (!relPath.endsWith('.pem')) return false;
    const text = readTracked(relPath).toString('utf8');
    return text.includes(dashArmored('CERTIFICATE'));
  });
}

function matchingPrivateKeys(certRelPath) {
  const certKey = fingerprint(publicKeyFromCert(certRelPath));
  if (!certKey) return [];
  return trackedPrivateKeyPaths().filter(
    (keyPath) => fingerprint(publicKeyFromPrivate(keyPath)) === certKey
  );
}

function isCaCertificate(relPath) {
  const text = opensslOk([
    'x509',
    '-in',
    path.join(repoRoot, relPath),
    '-noout',
    '-ext',
    'basicConstraints',
  ]);
  if (!text) return false;
  return /CA\s*:\s*TRUE/i.test(text.toString('utf8'));
}

function certificateVerifies(caRelPath, certRelPath) {
  const result = opensslOk([
    'verify',
    '-CAfile',
    path.join(repoRoot, caRelPath),
    path.join(repoRoot, certRelPath),
  ]);
  return Boolean(result && /:\s*OK\s*$/m.test(result.toString('utf8')));
}

/**
 * MySQL 5.7.44 sha256_password client transform, from
 * sql-common/client_authentication.cc and mysys_ssl/crypt_genhash_impl.cc:
 * XOR the NUL-terminated password with the 20-byte scramble, then
 * RSA-OAEP encrypt to the server public key.
 */
function encryptSha256PasswordExchange(publicKeyPem, password, scramble) {
  const passwd = Buffer.from(`${password}\0`, 'utf8');
  const scrambled = Buffer.alloc(passwd.length);
  passwd.copy(scrambled);
  for (let loop = 0; loop <= passwd.length - 1; loop += 1) {
    scrambled[loop] ^= scramble[loop % scramble.length];
  }
  return crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    },
    scrambled
  );
}

function decryptSha256PasswordExchange(privateKeyPem, ciphertext, scramble) {
  const plain = crypto.privateDecrypt(
    {
      key: privateKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    },
    ciphertext
  );
  const recovered = Buffer.from(plain);
  for (let loop = 0; loop <= recovered.length - 1; loop += 1) {
    recovered[loop] ^= scramble[loop % scramble.length];
  }
  return recovered.toString('utf8').replace(/\0$/, '');
}

function issueCertificate(caCertRel, caKeyRel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mysql-ca-'));
  try {
    const leafKey = path.join(dir, 'leaf.key');
    const csr = path.join(dir, 'leaf.csr');
    const leafCert = path.join(dir, 'leaf.crt');
    openssl([
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      leafKey,
      '-out',
      csr,
      '-subj',
      '/CN=probe',
    ]);
    openssl([
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      path.join(repoRoot, caCertRel),
      '-CAkey',
      path.join(repoRoot, caKeyRel),
      '-set_serial',
      '1',
      '-out',
      leafCert,
      '-days',
      '1',
    ]);
    const verify = opensslOk([
      'verify',
      '-CAfile',
      path.join(repoRoot, caCertRel),
      leafCert,
    ]);
    return Boolean(verify && /:\s*OK\s*$/m.test(verify.toString('utf8')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function loadApplicationPoolOptions() {
  const calls = [];
  const originalRequire = Module.prototype.require;
  const exit = process.exit;
  Module.prototype.require = function patchedRequire(id) {
    if (id === 'mysql2/promise') {
      return {
        createPool(options) {
          calls.push({ ...options });
          return {
            getConnection() {
              return Promise.resolve({ release() {} });
            },
          };
        },
      };
    }
    if (id === 'dotenv') {
      return { config() {} };
    }
    return originalRequire.apply(this, arguments);
  };
  process.exit = () => {
    throw new Error('db.js tried to exit while opening the pool');
  };
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_USER = 'placeholder-user';
  process.env.DB_PASSWORD = 'placeholder-password';
  process.env.DB_NAME = 'placeholder-db';
  process.env.DB_PORT = '3306';
  const dbPath = path.join(repoRoot, 'backend/src/config/db.js');
  try {
    delete require.cache[dbPath];
    originalRequire.call(module, dbPath);
  } finally {
    Module.prototype.require = originalRequire;
    process.exit = exit;
    delete require.cache[dbPath];
  }
  assert.equal(calls.length, 1);
  return calls[0];
}

test('tracked files do not contain a PEM private key', () => {
  const found = trackedPrivateKeyPaths();
  assert.deepEqual(
    found,
    [],
    `tracked PEM private keys: ${found.join(', ')}`
  );
});

test('tracked private keys do not match bundled MySQL certificates', () => {
  const matches = [];
  for (const certPath of trackedCertificates()) {
    for (const keyPath of matchingPrivateKeys(certPath)) {
      matches.push(`${keyPath} matches ${certPath}`);
    }
  }
  assert.deepEqual(matches, []);
});

test('bundled CA private key cannot issue a certificate the bundled CA verifies', () => {
  const issuances = [];
  for (const certPath of trackedCertificates()) {
    if (!isCaCertificate(certPath)) continue;
    for (const keyPath of matchingPrivateKeys(certPath)) {
      if (issueCertificate(certPath, keyPath)) {
        issuances.push(`${keyPath} issued a certificate verified by ${certPath}`);
      }
    }
  }
  assert.deepEqual(issuances, []);
});

test('server and client certificates are not paired with a tracked private key the CA already signed', () => {
  const cas = trackedCertificates().filter(isCaCertificate);
  const signedAndKeyed = [];
  for (const certPath of trackedCertificates()) {
    if (cas.includes(certPath)) continue;
    const keys = matchingPrivateKeys(certPath);
    if (keys.length === 0) continue;
    const signedByBundledCa = cas.some((caPath) =>
      certificateVerifies(caPath, certPath)
    );
    if (signedByBundledCa) {
      signedAndKeyed.push(
        `${keys.join(', ')} matches ${certPath}, which a tracked CA verifies`
      );
    }
  }
  assert.deepEqual(signedAndKeyed, []);
});

test('tracked private key cannot decrypt a sha256_password exchange to a tracked public key', () => {
  const scramble = Buffer.alloc(SCRAMBLE_LENGTH, 0x11);
  const recovered = [];
  const publicKeys = trackedFiles().filter(
    (relPath) => publicKeyFromSubjectPublicKey(relPath) !== null
  );
  for (const publicPath of publicKeys) {
    const publicPem = readTracked(publicPath);
    for (const privatePath of trackedPrivateKeyPaths()) {
      const privatePem = publicKeyFromPrivate(privatePath);
      if (
        !privatePem ||
        fingerprint(privatePem) !== fingerprint(publicKeyFromSubjectPublicKey(publicPath))
      ) {
        continue;
      }
      let password;
      try {
        const ciphertext = encryptSha256PasswordExchange(
          publicPem,
          PLACEHOLDER_PASSWORD,
          scramble
        );
        password = decryptSha256PasswordExchange(
          readTracked(privatePath),
          ciphertext,
          scramble
        );
      } catch (err) {
        continue;
      }
      if (password === PLACEHOLDER_PASSWORD) {
        recovered.push(
          `${privatePath} decrypted an OAEP exchange encrypted to ${publicPath}`
        );
      }
    }
  }
  assert.deepEqual(recovered, []);
});

test('application database pool does not enable TLS while a server private key is tracked', () => {
  const options = loadApplicationPoolOptions();
  const serverCerts = trackedCertificates().filter(
    (certPath) => !isCaCertificate(certPath)
  );
  const serverKeyPresent = serverCerts.some(
    (certPath) => matchingPrivateKeys(certPath).length > 0
  );
  assert.equal(
    serverKeyPresent && !options.ssl,
    false,
    'createPool options omit ssl while a matching server private key is tracked'
  );
});
