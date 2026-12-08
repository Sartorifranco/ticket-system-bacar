// backend/src/utils/loginThrottle.js
// Límite de intentos de inicio de sesión compartido por /api/auth/login y /api/users/login.
// Cada intento se reserva antes de comparar la contraseña, de forma síncrona, para que
// peticiones concurrentes no puedan superar el límite mientras bcrypt está en curso.
const net = require('net');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 15 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

const accountAttempts = new Map();
const sourceAttempts = new Map();

// Hash señuelo para que un email inexistente cueste lo mismo que una contraseña incorrecta.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);

const sweep = () => {
    const now = Date.now();
    for (const store of [accountAttempts, sourceAttempts]) {
        for (const [key, entry] of store) {
            if (entry.resetAt <= now) store.delete(key);
        }
    }
};
setInterval(sweep, SWEEP_INTERVAL_MS).unref();

// Agrupa IPv6 por su prefijo /64, ya que un solo cliente suele controlar el /64 entero.
const sourceKey = (ip) => {
    let addr = String(ip || '');
    if (addr.startsWith('::ffff:') && net.isIPv4(addr.slice(7))) addr = addr.slice(7);
    if (!net.isIPv6(addr)) return addr;
    const [head, tail = ''] = addr.split('::');
    const headParts = head ? head.split(':') : [];
    const tailParts = tail ? tail.split(':') : [];
    const fill = new Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill('0');
    const parts = addr.includes('::') ? [...headParts, ...fill, ...tailParts] : headParts;
    return parts.slice(0, 4).map((p) => p.toLowerCase().padStart(4, '0')).join(':') + '::/64';
};

const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

const liveEntry = (store, key, now) => {
    const entry = store.get(key);
    if (entry && entry.resetAt > now) return entry;
    if (entry) store.delete(key);
    return null;
};

const remainingMs = (entry, now) => (entry && entry.count >= MAX_FAILURES ? entry.resetAt - now : 0);

const bump = (store, key, now) => {
    const entry = liveEntry(store, key, now) || { count: 0, resetAt: now + WINDOW_MS };
    entry.count += 1;
    if (entry.count >= MAX_FAILURES) entry.resetAt = Math.max(entry.resetAt, now + LOCKOUT_MS);
    store.set(key, entry);
};

/**
 * Reserva un intento para la cuenta y la dirección de origen. La reserva cuenta como fallo
 * hasta que se llame a `succeeded()`.
 * @param {object} params
 * @param {string} params.ip Dirección de origen (req.ip).
 * @param {number|null} params.userId Id del usuario encontrado, o null si el email no existe.
 * @param {string} params.email Email enviado.
 * @returns {{ allowed: boolean, retryAfterSeconds: number, succeeded: function }}
 */
const reserveLoginAttempt = ({ ip, userId, email }) => {
    const now = Date.now();
    const srcKey = sourceKey(ip);
    const acctKey = userId != null ? `id:${userId}` : `email:${normalizeEmail(email)}`;

    const waitMs = Math.max(
        remainingMs(liveEntry(sourceAttempts, srcKey, now), now),
        remainingMs(liveEntry(accountAttempts, acctKey, now), now)
    );
    if (waitMs > 0) {
        return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1000), succeeded: () => {} };
    }

    bump(sourceAttempts, srcKey, now);
    bump(accountAttempts, acctKey, now);

    let settled = false;
    return {
        allowed: true,
        retryAfterSeconds: 0,
        succeeded: () => {
            if (settled) return;
            settled = true;
            accountAttempts.delete(acctKey);
            const src = sourceAttempts.get(srcKey);
            if (src) {
                src.count -= 1;
                if (src.count <= 0) sourceAttempts.delete(srcKey);
            }
        },
    };
};

module.exports = {
    reserveLoginAttempt,
    DUMMY_HASH,
    MAX_FAILURES,
};
