// backend/src/utils/deviceCredentialVault.js
// Cifrado de las contraseñas de dispositivos (bacar_keys.password).
// La clave de aplicación se lee de DEVICE_CREDENTIAL_KEY y nunca debe guardarse
// en la base de datos, en el directorio de datos de MySQL ni en el repositorio.
const crypto = require('crypto');

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MIN_SECRET_LENGTH = 32;
const KDF_INFO = 'bacar-device-credentials-v1';
const AAD = Buffer.from('bacar_keys.password', 'utf8');

class DeviceCredentialVaultError extends Error {}

let cachedSecret = null;
let cachedKey = null;

function getKey() {
    const secret = process.env.DEVICE_CREDENTIAL_KEY;
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
        throw new DeviceCredentialVaultError(
            `DEVICE_CREDENTIAL_KEY no está configurada o tiene menos de ${MIN_SECRET_LENGTH} caracteres.`
        );
    }
    if (secret !== cachedSecret) {
        cachedKey = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), KDF_INFO, 32));
        cachedSecret = secret;
    }
    return cachedKey;
}

function isConfigured() {
    try {
        getKey();
        return true;
    } catch (error) {
        return false;
    }
}

function isEncrypted(value) {
    return typeof value === 'string' && value.startsWith(PREFIX);
}

function encryptDeviceCredential(plaintext) {
    if (typeof plaintext !== 'string') {
        throw new DeviceCredentialVaultError('La contraseña del dispositivo debe ser un texto.');
    }
    const key = getKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return PREFIX + Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

// Devuelve null si el valor no está cifrado o no puede descifrarse con la clave actual.
function decryptDeviceCredential(stored) {
    if (!isEncrypted(stored)) {
        return null;
    }
    const key = getKey();
    const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
    if (raw.length < IV_LENGTH + TAG_LENGTH) {
        return null;
    }
    const iv = raw.subarray(0, IV_LENGTH);
    const tag = raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const ciphertext = raw.subarray(IV_LENGTH + TAG_LENGTH);
    try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
        decipher.setAAD(AAD);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (error) {
        return null;
    }
}

module.exports = {
    DeviceCredentialVaultError,
    isConfigured,
    isEncrypted,
    encryptDeviceCredential,
    decryptDeviceCredential,
};
