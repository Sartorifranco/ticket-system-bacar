// backend/src/controllers/feedbackController.js
const db = require('../config/db'); // Asegúrate de que esta ruta sea correcta a tu configuración de base de datos

/**
 * @route POST /api/feedback
 * @desc Permite a un cliente enviar feedback para un ticket cerrado/resuelto.
 * @access Private (solo clientes autenticados)
 */
exports.submitFeedback = async (req, res) => {
    const { ticket_id, rating, comment } = req.body;
    const user_id = req.user.id; // Asume que el ID del usuario se adjunta al objeto req por tu middleware de autenticación

    // Convertir una sola vez a valores primitivos: todas las consultas usan estos valores y no el input original.
    const ticketId = Number(ticket_id);
    const ratingValue = Number(rating);
    const commentValue = typeof comment === 'string' && comment.length > 0 ? comment : null;

    console.log(`[FeedbackController] Intentando enviar feedback para Ticket ID: ${ticketId}, User ID: ${user_id}, Rating: ${ratingValue}`);

    if (req.user.role !== 'client') {
        console.log(`[FeedbackController] Error 403: Solo los clientes pueden enviar feedback. Rol: ${req.user.role}`);
        return res.status(403).json({ success: false, message: 'Solo los clientes pueden calificar tickets.' });
    }

    // Validaciones básicas de entrada
    if (!ticket_id || !rating) {
        console.log('[FeedbackController] Error 400: Ticket ID y Rating son obligatorios.');
        return res.status(400).json({ success: false, message: 'Ticket ID y Rating son obligatorios.' });
    }

    if (!Number.isInteger(ticketId) || ticketId <= 0) {
        console.log('[FeedbackController] Error 400: Ticket ID inválido.');
        return res.status(400).json({ success: false, message: 'Ticket ID inválido.' });
    }

    if (!Number.isInteger(ratingValue) || ratingValue < 1 || ratingValue > 5) {
        console.log('[FeedbackController] Error 400: La calificación debe ser un número entre 1 y 5.');
        return res.status(400).json({ success: false, message: 'La calificación debe ser un número entre 1 y 5.' });
    }

    if (comment !== undefined && comment !== null && typeof comment !== 'string') {
        console.log('[FeedbackController] Error 400: El comentario debe ser texto.');
        return res.status(400).json({ success: false, message: 'El comentario debe ser texto.' });
    }

    try {
        // 1. Verificar si el usuario ya ha enviado feedback para este ticket
        const [existingFeedback] = await db.query(
            'SELECT id FROM ticket_feedback WHERE ticket_id = ? AND user_id = ?',
            [ticketId, user_id]
        );

        if (existingFeedback.length > 0) {
            console.log(`[FeedbackController] Error 409: Feedback duplicado detectado para Ticket ID ${ticketId} y User ID ${user_id}.`);
            return res.status(409).json({ success: false, message: 'Ya has calificado este ticket.' });
        }

        // 2. Insertar el feedback solo si el ticket pertenece al usuario autenticado y está resuelto/cerrado.
        // La autorización y la escritura ocurren en la misma sentencia, sobre la misma fila de tickets.
        const [result] = await db.query(
            `INSERT INTO ticket_feedback (ticket_id, user_id, rating, comment)
             SELECT t.id, t.user_id, ?, ?
             FROM tickets t
             WHERE t.id = ? AND t.user_id = ? AND t.status IN ('resolved', 'closed')`,
            [ratingValue, commentValue, ticketId, user_id]
        );

        if (result.affectedRows === 0) {
            const [ownedRows] = await db.query(
                'SELECT status FROM tickets WHERE id = ? AND user_id = ?',
                [ticketId, user_id]
            );
            if (ownedRows.length > 0) {
                console.log(`[FeedbackController] Error 400: Solo se puede calificar tickets resueltos o cerrados. Estado actual: ${ownedRows[0].status}`);
                return res.status(400).json({ success: false, message: 'Solo se puede calificar tickets resueltos o cerrados.' });
            }
            console.log(`[FeedbackController] Error 404: Ticket con ID ${ticketId} no encontrado o no pertenece al usuario ${user_id}.`);
            return res.status(404).json({ success: false, message: 'Ticket no encontrado.' });
        }

        console.log(`[FeedbackController] Feedback enviado exitosamente. ID: ${result.insertId}`);
        res.status(201).json({ success: true, message: 'Feedback enviado exitosamente.', feedbackId: result.insertId });

    } catch (error) {
        console.error('[FeedbackController] Error al enviar feedback:', error);
        // Manejo específico para errores de clave única que vienen de la DB
        // Esto es una segunda línea de defensa si la verificación previa falla por alguna razón
        if (error.code === 'ER_DUP_ENTRY' || (error.sqlMessage && error.sqlMessage.includes('Duplicate entry'))) {
            console.log(`[FeedbackController] Error 409 (DB): Feedback duplicado detectado por la base de datos para Ticket ID ${ticketId} y User ID ${user_id}.`);
            return res.status(409).json({ success: false, message: 'Ya has calificado este ticket.' });
        }
        console.log('[FeedbackController] Error 500: Error interno del servidor al procesar el feedback.');
        res.status(500).json({ success: false, message: 'Error interno del servidor al procesar el feedback.' });
    }
};
