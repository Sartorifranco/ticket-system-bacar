// backend/src/app.js
const express = require('express');
const dotenv = require('dotenv');
const cors = require('cors');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');

// Cargar variables de entorno
dotenv.config();

const app = express();

// Crear un servidor HTTP a partir de la aplicación Express
const server = http.createServer(app);

// Configurar Socket.IO
const io = new Server(server, {
    cors: {
        origin: process.env.FRONTEND_URL || 'http://localhost:3000',
        methods: ['GET', 'POST'],
        credentials: true
    }
});

// Middleware para parsear JSON
app.use(express.json());

// Configuración de CORS para Express (para las rutas REST)
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Conexión a la base de datos
const pool = require('./config/db');
const { authenticateSocket, ownRooms, joinAuthorizedRoom } = require('./utils/socketRooms');

// Importar rutas
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const ticketRoutes = require('./routes/ticketRoutes');
const departmentRoutes = require('./routes/departmentRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const activityLogRoutes = require('./routes/activityLogRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const reportRoutes = require('./routes/reportRoutes');
const feedbackRoutes = require('./routes/feedbackRoutes'); // Ya estaba descomentada
const bacarKeyRoutes = require('./routes/bacarKeyRoutes'); // <-- ¡DESCOMENTADA!

// Usar rutas
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/activity-logs', activityLogRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/feedback', feedbackRoutes); // Ya estaba descomentada
app.use('/api/bacar-keys', bacarKeyRoutes); // <-- ¡DESCOMENTADA!

// Hacer que 'io' esté disponible en las solicitudes de Express
app.set('io', io);

// Lógica de Socket.IO
io.use(authenticateSocket);

io.on('connection', (socket) => {
    const user = socket.data.user;
    if (!user) {
        console.log(`[Socket.IO Server] Socket ${socket.id} sin autenticación válida. Desconectando.`);
        socket.disconnect(true);
        return;
    }

    console.log(`[Socket.IO Server] Socket ${socket.id} autenticado como usuario ${user.id} (${user.role})`);
    for (const roomName of ownRooms(user)) {
        socket.join(roomName);
    }

    socket.on('joinRoom', async (data) => {
        const roomName = data && data.roomName;
        try {
            if (await joinAuthorizedRoom(socket, roomName)) {
                console.log(`[Socket.IO Server] Socket ${socket.id} se unió a la sala '${roomName}'.`);
            } else {
                console.log(`[Socket.IO Server] Socket ${socket.id} no autorizado para la sala '${roomName}'.`);
            }
        } catch (error) {
            console.error(`[Socket.IO Server] Error al unir el socket ${socket.id} a la sala:`, error.message);
        }
    });

    socket.on('leaveRoom', (data) => {
        const roomName = data && data.roomName;
        if (typeof roomName !== 'string' || roomName === socket.id) return;
        socket.leave(roomName);
        console.log(`[Socket.IO Server] Socket ${socket.id} dejó la sala '${roomName}'.`);
    });

    socket.on('disconnect', (reason) => {
        console.log(`[Socket.IO Server] Usuario desconectado: ${socket.id}. Razón: ${reason}`);
    });
});


// Servir archivos estáticos en producción
if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.join(__dirname, '../../frontend/build')));

    app.get('*', (req, res) =>
        res.sendFile(path.resolve(__dirname, '../../frontend', 'build', 'index.html'))
    );
} else {
    app.get('/', (req, res) => res.send('API is running...'));
}

const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
    console.log(`Servidor iniciado en http://0.0.0.0:${PORT}`);
});
