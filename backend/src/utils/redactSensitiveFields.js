// backend/src/utils/redactSensitiveFields.js

// Credential columns that must never be stored in or returned from activity logs.
const SENSITIVE_KEYS = new Set(['password', 'password_hash', 'token']);

const redactSensitiveFields = (value) => {
    if (Array.isArray(value)) {
        return value.map(redactSensitiveFields);
    }
    if (value === null || typeof value !== 'object' || value instanceof Date || Buffer.isBuffer(value)) {
        return value;
    }
    const result = {};
    for (const [key, nested] of Object.entries(value)) {
        if (SENSITIVE_KEYS.has(key.toLowerCase())) {
            continue;
        }
        result[key] = redactSensitiveFields(nested);
    }
    return result;
};

module.exports = {
    redactSensitiveFields,
};
