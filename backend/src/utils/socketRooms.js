// backend/src/utils/socketRooms.js
const jwt = require('jsonwebtoken');
const pool = require('../config/db');

const TICKET_ROOM_PATTERN = /^ticket-(\d+)$/;

// Mirrors the REST authenticateToken middleware: the token only identifies the
// user, role and department always come from the database.
const authenticateSocket = async (socket, next) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (typeof token !== 'string' || token === '') {
        return next();
    }

    let decoded;
    try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (error) {
        console.error('[Socket.IO Server] Error de autenticación de Socket.IO:', error.message);
        return next();
    }

    try {
        const [rows] = await pool.execute(
            'SELECT id, username, role, department_id FROM users WHERE id = ?',
            [decoded.id]
        );
        if (rows.length > 0) {
            socket.data.user = rows[0];
        }
        return next();
    } catch (error) {
        console.error('[Socket.IO Server] Error al cargar el usuario del socket:', error.message);
        return next(new Error('No autorizado'));
    }
};

const canAccessTicket = (user, ticket) => {
    if (!user || !ticket) return false;
    if (user.role === 'admin') return true;
    if (user.role === 'client') return ticket.user_id === user.id;
    if (user.role === 'agent') {
        return ticket.assigned_to_user_id === user.id
            || (user.department_id != null && ticket.department_id === user.department_id);
    }
    return false;
};

const ownRooms = (user) => {
    const rooms = [`user-${user.id}`];
    if (user.role) rooms.push(user.role);
    if (user.department_id != null) rooms.push(`department-${user.department_id}`);
    return rooms;
};

const joinAuthorizedRoom = async (socket, roomName) => {
    const user = socket.data.user;
    if (!user || typeof roomName !== 'string') return false;

    if (ownRooms(user).includes(roomName)) {
        socket.join(roomName);
        return true;
    }

    const ticketMatch = TICKET_ROOM_PATTERN.exec(roomName);
    if (ticketMatch) {
        const [rows] = await pool.execute(
            'SELECT id, user_id, assigned_to_user_id, department_id FROM tickets WHERE id = ?',
            [Number(ticketMatch[1])]
        );
        if (rows.length > 0 && canAccessTicket(user, rows[0])) {
            socket.join(roomName);
            return true;
        }
    }

    return false;
};

// Ticket-room membership is granted once at join time, but access can change
// afterwards (reassignment, department move), so every delivery is checked
// against the ticket row that is being broadcast.
const emitToTicketRoom = async (io, ticket, eventName, payload) => {
    const roomName = `ticket-${ticket.id}`;
    const sockets = await io.in(roomName).fetchSockets();
    for (const socket of sockets) {
        if (canAccessTicket(socket.data.user, ticket)) {
            socket.emit(eventName, payload);
        } else {
            socket.leave(roomName);
        }
    }
};

module.exports = {
    authenticateSocket,
    canAccessTicket,
    ownRooms,
    joinAuthorizedRoom,
    emitToTicketRoom,
};
