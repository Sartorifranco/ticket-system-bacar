// backend/src/controllers/bacarKeyController.js
const pool = require('../config/db');
const asyncHandler = require('../middleware/asyncHandler');
const { createActivityLog } = require('../utils/activityLogger');
const {
    DeviceCredentialVaultError,
    isConfigured: isVaultConfigured,
    isEncrypted,
    encryptDeviceCredential,
    decryptDeviceCredential,
} = require('../utils/deviceCredentialVault');

const sealPassword = (res, password) => {
    if (typeof password !== 'string') {
        res.status(400);
        throw new Error('La contraseña del dispositivo debe ser un texto.');
    }
    try {
        return encryptDeviceCredential(password);
    } catch (error) {
        if (error instanceof DeviceCredentialVaultError) {
            console.error('[BacarKeys] No se puede cifrar la contraseña del dispositivo:', error.message);
            res.status(500);
            throw new Error('El almacén de credenciales de dispositivos no está configurado.');
        }
        throw error;
    }
};

// Cifra en el lugar una contraseña heredada en texto plano. La condición sobre el
// valor leído evita sobrescribir un cambio concurrente.
const encryptLegacyRow = async (id, storedPassword) => {
    const sealed = encryptDeviceCredential(storedPassword);
    await pool.execute(
        'UPDATE bacar_keys SET password = ?, updated_at = updated_at WHERE id = ? AND password = ?',
        [sealed, id, storedPassword]
    );
};

// @desc    Encrypt any Bacar key passwords still stored in plain text
const encryptLegacyBacarKeyPasswords = async () => {
    if (!isVaultConfigured()) {
        console.warn('[BacarKeys] DEVICE_CREDENTIAL_KEY no está configurada; no se cifraron contraseñas heredadas.');
        return 0;
    }
    const [rows] = await pool.execute('SELECT id, password FROM bacar_keys');
    let migrated = 0;
    for (const row of rows) {
        if (row.password != null && !isEncrypted(row.password)) {
            await encryptLegacyRow(row.id, row.password);
            migrated += 1;
        }
    }
    if (migrated > 0) {
        console.log(`[BacarKeys] ${migrated} contraseña(s) de dispositivo heredada(s) cifrada(s).`);
    }
    return migrated;
};

// @desc    Get all Bacar keys
// @route   GET /api/bacar-keys
// @access  Admin
const getBacarKeys = asyncHandler(async (req, res) => {
    const [keys] = await pool.execute('SELECT id, device_user, username, notes, created_at, updated_at FROM bacar_keys');
    res.status(200).json(keys);
});

// @desc    Get single Bacar key by ID (only place the device password is decrypted)
// @route   GET /api/bacar-keys/:id
// @access  Admin
const getBacarKeyById = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const [keyRows] = await pool.execute('SELECT id, device_user, username, password, notes, created_at, updated_at FROM bacar_keys WHERE id = ?', [id]);

    if (keyRows.length === 0) {
        res.status(404);
        throw new Error('Clave Bacar no encontrada.');
    }
    const { password: storedPassword, ...key } = keyRows[0];

    let password = null;
    if (isVaultConfigured()) {
        if (isEncrypted(storedPassword)) {
            password = decryptDeviceCredential(storedPassword);
        } else if (storedPassword != null) {
            await encryptLegacyRow(key.id, storedPassword);
            password = storedPassword;
        }
    }
    if (password === null) {
        console.error(`[BacarKeys] No se pudo descifrar la contraseña de la clave Bacar #${key.id}.`);
    }

    res.status(200).json({ ...key, password, password_available: password !== null });
});

// @desc    Create new Bacar key
// @route   POST /api/bacar-keys
// @access  Admin
const createBacarKey = asyncHandler(async (req, res) => {
    const { device_user, username, password, notes } = req.body;
    const userId = req.user.id;

    if (!device_user || !username || !password) {
        res.status(400);
        throw new Error('Por favor, ingrese el usuario del dispositivo, el usuario y la contraseña.');
    }

    const sealedPassword = sealPassword(res, password);

    const [result] = await pool.execute(
        'INSERT INTO bacar_keys (device_user, username, password, notes) VALUES (?, ?, ?, ?)',
        [device_user, username, sealedPassword, notes || null]
    );

    const newKeyId = result.insertId;

    await createActivityLog(
        userId,
        'bacar_key',
        'created',
        `Clave Bacar creada para dispositivo: "${device_user}" (Usuario: ${username})`,
        newKeyId,
        null,
        { device_user, username, password: '********', notes } // No loggear la contraseña real
    );

    res.status(201).json({
        success: true,
        message: 'Clave Bacar creada exitosamente.',
        keyId: newKeyId,
    });
});

// @desc    Update Bacar key
// @route   PUT /api/bacar-keys/:id
// @access  Admin
const updateBacarKey = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { device_user, username, password, notes } = req.body;
    const userId = req.user.id;

    const [existingKeyRows] = await pool.execute('SELECT * FROM bacar_keys WHERE id = ?', [id]);
    if (existingKeyRows.length === 0) {
        res.status(404);
        throw new Error('Clave Bacar no encontrada.');
    }
    const oldKeyData = existingKeyRows[0];

    const updateFields = {};
    const updateParams = [];

    if (device_user !== undefined) { updateFields.device_user = device_user; updateParams.push(device_user); }
    if (username !== undefined) { updateFields.username = username; updateParams.push(username); }
    if (password !== undefined && password !== null && password !== '') {
        updateFields.password = '********';
        updateParams.push(sealPassword(res, password));
    }
    if (notes !== undefined) { updateFields.notes = notes; updateParams.push(notes || null); }

    if (Object.keys(updateFields).length === 0) {
        res.status(400);
        throw new Error('No se proporcionaron campos para actualizar.');
    }

    const setClauses = Object.keys(updateFields).map(key => `${key} = ?`).join(', ');
    updateParams.push(id);

    await pool.execute(`UPDATE bacar_keys SET ${setClauses}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, updateParams);

    const [updatedKeyRows] = await pool.execute('SELECT * FROM bacar_keys WHERE id = ?', [id]);
    const newKeyData = updatedKeyRows[0];

    await createActivityLog(
        userId,
        'bacar_key',
        'updated',
        `Clave Bacar #${id} actualizada para dispositivo: "${newKeyData.device_user}"`,
        parseInt(id),
        { ...oldKeyData, password: '********' },
        { ...newKeyData, password: '********' }
    );

    res.status(200).json({
        success: true,
        message: 'Clave Bacar actualizada exitosamente.',
        updatedFields: updateFields,
    });
});

// @desc    Delete Bacar key
// @route   DELETE /api/bacar-keys/:id
// @access  Admin
const deleteBacarKey = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const userId = req.user.id;

    const [existingKeyRows] = await pool.execute('SELECT * FROM bacar_keys WHERE id = ?', [id]);
    if (existingKeyRows.length === 0) {
        res.status(404);
        throw new Error('Clave Bacar no encontrada.');
    }
    const deletedKeyData = existingKeyRows[0];

    await pool.execute('DELETE FROM bacar_keys WHERE id = ?', [id]);

    await createActivityLog(
        userId,
        'bacar_key',
        'deleted',
        `Clave Bacar eliminada para dispositivo: "${deletedKeyData.device_user}" (ID: ${id})`,
        parseInt(id),
        { ...deletedKeyData, password: '********' },
        null
    );

    res.status(200).json({
        success: true,
        message: 'Clave Bacar eliminada exitosamente.',
    });
});

module.exports = {
    getBacarKeys,
    getBacarKeyById,
    createBacarKey,
    updateBacarKey,
    deleteBacarKey,
    encryptLegacyBacarKeyPasswords,
};
