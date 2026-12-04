'use strict';

/*
 * Spec for the committed MySQL private-key exposure.
 *
 * These tests fail while a usable PEM private key is tracked at HEAD.
 * They pass once no such key remains in the tree that a clone checks out.
 * Reading the blobs through git is the point: .gitignore names mysql_data/
 * and still does not hide a key that is already tracked.
 *
 * The password check follows MySQL 5.7.44, the server named on the
 * auto-generated certificates in this data directory:
 *   include/my_global.h:796-799
 *     default filenames ca.pem, ca-key.pem, server-cert.pem, server-key.pem
 *   sql/mysqld.cc:3317-3326
 *     a data directory that already contains those files is used for TLS
 *   sql/auth/sql_authentication.cc:93-94 and :3026-3031
 *     private_key.pem decrypts an unencrypted sha256_password exchange
 *     with RSA_PKCS1_OAEP_PADDING, then xor_string
 *   sql-common/client_authentication.cc:241-258
 *     the client XORs the password with the scramble, then RSA_public_encrypt
 *   mysys_ssl/crypt_genhash_impl.cc:437-445
 *     xor_string covers every byte through to_len inclusive
 *   include/mysql_com.h:96
 *     SCRAMBLE_LENGTH is 20
 *
 * The plaintext in this file is a placeholder. Key bytes are never printed.
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const test = require('node:test');

const SCRAMBLE_LENGTH = 20;
const PLACEHOLDER_PASSWORD = 'placeholder';

const PRIVATE_KEY_BANNERS = [
  '-----BEGIN RSA PRIVATE KEY-----',
  '-----BEGIN PRIVATE KEY-----',
  '-----BEGIN EC PRIVATE KEY-----',
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  '-----BEGIN ENCRYPTED PRIVATE KEY-----',
];

const PUBLIC_PEERS = {
  'mysql_data/server-key.pem': { kind: 'cert', path: 'mysql_data/server-cert.pem' },
  'mysql_data/ca-key.pem': { kind: 'cert', path: 'mysql_data/ca.pem' },
  'mysql_data/client-key.pem': { kind: 'cert', path: 'mysql_data/client-cert.pem' },
  'mysql_data/private_key.pem': { kind: 'spki', path: 'mysql_data/public_key.pem' },
};

function git(args) {
  return execFileSync('git', args, {
    cwd: pathToRepo(),
    maxBuffer: 8 * 1024 * 1024,
  });
}

function pathToRepo() {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
}

function trackedPrivateKeyPaths() {
  let stdout;
  try {
    stdout = git([
      'grep',
      '-a',
      '-l',
      ...PRIVATE_KEY_BANNERS.flatMap((banner) => ['-e', banner]),
      'HEAD',
    ]).toString('utf8');
  } catch (err) {
    if (err.status === 1) {
      return [];
    }
    throw err;
  }
  return stdout
    .split('\n')
    .map((line) => line.replace(/^HEAD:/, '').trim())
    .filter(Boolean)
    .sort();
}

function trackedBlob(path) {
  return git(['cat-file', 'blob', `HEAD:${path}`]);
}

function isTracked(path) {
  try {
    git(['cat-file', '-e', `HEAD:${path}`]);
    return true;
  } catch (err) {
    if (err.status === 1) {
      return false;
    }
    throw err;
  }
}

function spkiDer(material) {
  return crypto.createPublicKey(material).export({ type: 'spki', format: 'der' });
}

function peerSpki(peer) {
  const body = trackedBlob(peer.path);
  if (peer.kind === 'cert') {
    return new crypto.X509Certificate(body).publicKey.export({
      type: 'spki',
      format: 'der',
    });
  }
  return spkiDer(body);
}

// mysys_ssl/crypt_genhash_impl.cc:437-445, loop condition is <= to_len.
function xorString(buffer, toLen, pattern) {
  const out = Buffer.from(buffer);
  for (let loop = 0; loop <= toLen; loop += 1) {
    out[loop] ^= pattern[loop % pattern.length];
  }
  return out;
}

function oaepRoundTrip(privatePem) {
  const placeholder = Buffer.from(PLACEHOLDER_PASSWORD, 'utf8');
  const encrypted = crypto.publicEncrypt(
    {
      key: crypto.createPublicKey(privatePem),
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    },
    placeholder,
  );
  const decrypted = crypto.privateDecrypt(
    {
      key: privatePem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    },
    encrypted,
  );
  return decrypted.equals(placeholder);
}

/**
 * Client encrypt then server decrypt for sha256_password on a connection
 * that is not using TLS. The scramble stands in for the 20-byte scramble
 * the server sends in the clear.
 */
function recoversPlaceholderPassword(privatePem, publicPem) {
  const passwd = Buffer.from(`${PLACEHOLDER_PASSWORD}\0`, 'utf8');
  const passwdLen = passwd.length;
  const scramble = Buffer.alloc(SCRAMBLE_LENGTH, 0x41);
  const scrambled = xorString(passwd, passwdLen - 1, scramble);
  const encrypted = crypto.publicEncrypt(
    { key: publicPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
    scrambled.subarray(0, passwdLen),
  );
  const decrypted = crypto.privateDecrypt(
    { key: privatePem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING },
    encrypted,
  );
  const restored = xorString(decrypted, passwdLen - 1, scramble);
  const end = restored.indexOf(0);
  if (end < 0) {
    return false;
  }
  return restored.subarray(0, end).toString('utf8') === PLACEHOLDER_PASSWORD;
}

test('HEAD does not track a usable MySQL private key', () => {
  const leaks = [];
  for (const path of trackedPrivateKeyPaths()) {
    const privatePem = trackedBlob(path);
    let usable = false;
    try {
      crypto.createPrivateKey(privatePem);
      usable = oaepRoundTrip(privatePem);
    } catch (err) {
      if (err.code !== 'ERR_OSSL_UNSUPPORTED' && !/unsupported|not supported|bad decrypt|no start line/i.test(String(err.message))) {
        throw new Error(`could not parse tracked private key ${path}`);
      }
      usable = false;
    }
    if (!usable) {
      continue;
    }

    const peer = PUBLIC_PEERS[path];
    if (peer && isTracked(peer.path)) {
      const same = Buffer.compare(spkiDer(privatePem), peerSpki(peer)) === 0;
      assert.equal(same, true, `${path} does not match ${peer.path}`);
    }

    if (path === 'mysql_data/private_key.pem' && isTracked('mysql_data/public_key.pem')) {
      const recovered = recoversPlaceholderPassword(
        privatePem,
        trackedBlob('mysql_data/public_key.pem'),
      );
      assert.equal(
        recovered,
        true,
        'mysql_data/private_key.pem did not recover a placeholder password from a sha256_password exchange',
      );
    }

    leaks.push(path);
  }

  assert.deepEqual(
    leaks,
    [],
    `usable private keys are still tracked: ${leaks.join(', ')}`,
  );
});
