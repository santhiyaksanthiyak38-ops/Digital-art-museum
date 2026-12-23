import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { Server as SocketIOServer } from 'socket.io';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { createApiRouter } from './server/routes.ts';
import { getDb, persistDb, type CanvasStroke } from './server/store.ts';
import { tryConnectMongo } from './server/models/mongoose.ts';

dotenv.config();

async function startServer() {
  const app = express();
  const server = http.createServer(app);

  // Initialize database & optional MongoDB connection
  getDb();
  const mongoConnected = await tryConnectMongo();
  if (mongoConnected) {
    console.log('Connected to MongoDB via MONGODB_URI.');
  }

  app.set('trust proxy', 1);
  app.use(express.json({ limit: '6mb' }));
  app.use(express.urlencoded({ extended: true, limit: '6mb' }));

  // API routes
  app.use('/api', createApiRouter());

  // API error handler (including multer upload validation errors)
  app.use('/api', (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: err.message || 'Invalid request payload.' });
  });

  // Real-time Collaborative Art Studio via Socket.IO
  const io = new SocketIOServer(server, {
    path: '/socket.io',
    cors: { origin: false },
  });

  const roomPresence = new Map<string, Map<string, { name: string; color: string }>>();

  io.on('connection', (socket) => {
    let activeRoom = '';

    socket.on('studio:join', (payload: { roomCode?: string; name?: string; color?: string }) => {
      const roomCode = typeof payload?.roomCode === 'string' ? payload.roomCode.slice(0, 60) : 'equinox-light';
      const userName = typeof payload?.name === 'string' ? payload.name.slice(0, 60) : 'Guest Artist';
      const color = typeof payload?.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(payload.color) ? payload.color : '#D4AF37';

      if (activeRoom) {
        socket.leave(activeRoom);
        roomPresence.get(activeRoom)?.delete(socket.id);
        io.to(activeRoom).emit('studio:presence', Array.from(roomPresence.get(activeRoom)?.values() || []));
      }

      activeRoom = roomCode;
      socket.join(roomCode);
      if (!roomPresence.has(roomCode)) roomPresence.set(roomCode, new Map());
      roomPresence.get(roomCode)!.set(socket.id, { name: userName, color });

      const db = getDb();
      const strokes = db.canvasStrokes[roomCode] || [];
      socket.emit('studio:init', { roomCode, strokes });
      io.to(roomCode).emit('studio:presence', Array.from(roomPresence.get(roomCode)!.values()));
    });

    socket.on('studio:stroke', (stroke: CanvasStroke) => {
      if (!activeRoom || !stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return;
      const db = getDb();
      if (!db.canvasStrokes[activeRoom]) db.canvasStrokes[activeRoom] = [];
      // Idempotency guard against duplicate strokes
      if (db.canvasStrokes[activeRoom].some((s) => s.id === stroke.id)) return;
      const cleanStroke: CanvasStroke = {
        id: String(stroke.id).slice(0, 40),
        color: /^#[0-9A-Fa-f]{6}$/.test(stroke.color) ? stroke.color : '#F8FAFC',
        width: Math.min(28, Math.max(1, Number(stroke.width) || 3)),
        points: stroke.points.slice(0, 400).map((p) => ({
          x: Number(p.x) || 0,
          y: Number(p.y) || 0,
        })),
        authorName: String(stroke.authorName || 'Artist').slice(0, 60),
      };
      db.canvasStrokes[activeRoom].push(cleanStroke);
      if (db.canvasStrokes[activeRoom].length > 300) {
        db.canvasStrokes[activeRoom] = db.canvasStrokes[activeRoom].slice(-300);
      }
      persistDb();
      socket.to(activeRoom).emit('studio:stroke', cleanStroke);
    });

    socket.on('studio:clear', () => {
      if (!activeRoom) return;
      const db = getDb();
      db.canvasStrokes[activeRoom] = [];
      persistDb();
      io.to(activeRoom).emit('studio:cleared');
    });

    socket.on('disconnect', () => {
      if (activeRoom && roomPresence.has(activeRoom)) {
        roomPresence.get(activeRoom)!.delete(socket.id);
        io.to(activeRoom).emit('studio:presence', Array.from(roomPresence.get(activeRoom)!.values()));
      }
    });
  });

  // Frontend middleware (Vite in dev, static dist in prod)
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Aurelia Digital Art Museum running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
