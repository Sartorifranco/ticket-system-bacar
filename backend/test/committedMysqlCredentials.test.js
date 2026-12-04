/**
 * The committed MySQL data directory must not contain account credentials.
 *
 * These tests describe the fixed tree: password hashes and private keys are
 * absent from every blob git still tracks under mysql_data. They fail while
 * those blobs are in the index.
 *
 * Run from the repository root:
 *   node --test backend/test/committedMysqlCredentials.test.js
 */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..', '..');

const NATIVE_PASSWORD_HASH = /\*[0-9A-F]{40}/g;
const BCRYPT_PASSWORD_HASH = /\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}/g;
const PRIVATE_KEY_PEM = /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g;

function trackedDatadirFiles() {
  const output = execFileSync('git', ['ls-files', '-z', '--', 'mysql_data'], {
    cwd: repoRoot,
  });
  return output.toString('utf8').split('\0').filter(Boolean);
}

function blob(file) {
  return execFileSync('git', ['cat-file', 'blob', `HEAD:${file}`], {
    cwd: repoRoot,
    maxBuffer: 128 * 1024 * 1024,
  });
}

function disclosures(pattern) {
  const found = [];
  for (const file of trackedDatadirFiles()) {
    const matches = blob(file).toString('latin1').match(pattern);
    if (matches && matches.length > 0) {
      found.push(`${file}: ${matches.length}`);
    }
  }
  return found;
}

test('tracked mysql_data blobs do not contain mysql_native_password hashes', () => {
  const found = disclosures(NATIVE_PASSWORD_HASH);
  assert.deepEqual(
    found,
    [],
    `mysql_native_password hashes are still committed:\n${found.join('\n')}`
  );
});

test('tracked mysql_data blobs do not contain bcrypt password hashes', () => {
  const found = disclosures(BCRYPT_PASSWORD_HASH);
  assert.deepEqual(
    found,
    [],
    `bcrypt password hashes are still committed:\n${found.join('\n')}`
  );
});

test('tracked mysql_data blobs do not contain PEM private keys', () => {
  const found = disclosures(PRIVATE_KEY_PEM);
  assert.deepEqual(
    found,
    [],
    `PEM private keys are still committed:\n${found.join('\n')}`
  );
});
