// backend/src/utils/secureTransport.js
const fs = require('fs');
const http = require('http');
const https = require('https');

// X-Forwarded-Proto is only honored when the peer matches Express's
// 'trust proxy' setting; otherwise any client could claim https.
const isSecureConnection = (req, trust) => {
    const socket = req.socket || req.connection;
    if (socket && socket.encrypted) {
        return true;
    }
    if (!socket || !trust(socket.remoteAddress, 0)) {
        return false;
    }
    const header = req.headers['x-forwarded-proto'] || '';
    return header.split(',')[0].trim().toLowerCase() === 'https';
};

const requireSecureTransport = (req, res, next) => {
    if (!isSecureConnection(req, req.app.get('trust proxy fn'))) {
        res.set('Connection', 'close');
        return res.status(403).json({ message: 'Se requiere una conexión HTTPS.' });
    }
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
};

const createServer = (app) => {
    const certFile = process.env.TLS_CERT_FILE;
    const keyFile = process.env.TLS_KEY_FILE;

    if (certFile && keyFile) {
        return https.createServer({
            cert: fs.readFileSync(certFile),
            key: fs.readFileSync(keyFile),
        }, app);
    }
    if (certFile || keyFile) {
        throw new Error('TLS_CERT_FILE y TLS_KEY_FILE deben definirse juntos.');
    }

    console.warn('[Seguridad] TLS no configurado: el servidor escucha en HTTP y rechazará toda petición que no llegue por HTTPS a través de un proxy de confianza (TRUST_PROXY).');
    return http.createServer(app);
};

module.exports = {
    isSecureConnection,
    requireSecureTransport,
    createServer,
};
