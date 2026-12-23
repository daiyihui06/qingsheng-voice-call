'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { ExpressPeerServer } = require('peer');
const { WebSocketServer } = require('ws');
const { getIceServers } = require('./ice');
const { clientIp, createRateLimiter, isAllowedOrigin } = require('./security');
const { CONTACTS_WS_PATH, createContactsService } = require('./contacts');
const { ROOMS_WS_PATH, createRoomsService } = require('./rooms');

const PORT = Number(process.env.PORT || 9000);
const HOST = process.env.HOST || '127.0.0.1';
const WEB_DIR = path.join(__dirname, '..', 'web');

const app = express();
app.disable('x-powered-by');

app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'microphone=(self)',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self' ws: wss:",
      "media-src 'self' blob:",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  });
  next();
});

const server = http.createServer(app);

// A malformed signaling message or a socket failure must never take the
// whole process down: peer@1.0.2 forwards those failures as 'error'
// events, and an unhandled EventEmitter 'error' throws.
server.on('error', (err) => {
  console.error('[server] error:', err && err.message);
});

// Four friends in one room behind one NAT address is four PeerJS
// sockets, and a network flap can leave each old half-open socket
// counted next to its replacement for a while, so ten was tight for
// a group room even though it suited 1:1. Twenty matches contacts.
const MAX_SIGNALING_CONNECTIONS_PER_IP = 20;
const signalingConnections = new Map();
let signalingWsPath = null;

function upgradePathname(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function createSignalingWebSocketServer(options) {
  // noServer on purpose: a WebSocketServer attached directly to the HTTP
  // server aborts upgrade requests for every other path, which would kill
  // the contacts websocket. Each server claims exactly its own path.
  const { server: httpServer, path: wsPath, ...rest } = options;
  signalingWsPath = wsPath;
  const wss = new WebSocketServer({
    ...rest,
    noServer: true,
    path: wsPath,
    // SDP/ICE messages are a few KB to a few tens of KB; the ws default
    // is 100 MiB, which is far more memory than one frame should claim.
    maxPayload: 128 * 1024,
    verifyClient: ({ origin, req }, done) => {
      done(isAllowedOrigin(origin || (req.headers && req.headers.origin)), 403);
    },
  });
  wss.on('error', (err) => {
    console.error('[peer] websocket error:', err && err.message);
  });
  wss.on('connection', (socket, req) => {
    const ip = clientIp(req);
    const count = signalingConnections.get(ip) || 0;
    if (count >= MAX_SIGNALING_CONNECTIONS_PER_IP) {
      socket.close(1013, 'too many connections');
      return;
    }
    signalingConnections.set(ip, count + 1);
    socket.once('close', () => {
      const remaining = (signalingConnections.get(ip) || 1) - 1;
      if (remaining > 0) signalingConnections.set(ip, remaining);
      else signalingConnections.delete(ip);
    });
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if (upgradePathname(req) !== wsPath) return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  return wss;
}

const peerServer = ExpressPeerServer(server, {
  path: '/',
  proxied: true,
  allow_discovery: false,
  concurrent_limit: 200,
  corsOptions: {
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
  },
  createWebSocketServer: createSignalingWebSocketServer,
});

peerServer.on('error', (err) => {
  console.error('[peer] error:', err && err.message);
});
// Peer IDs are room credentials for the host, so they are never logged.
peerServer.on('connection', () => {
  console.log('[peer] connected');
});
peerServer.on('disconnect', () => {
  console.log('[peer] disconnected');
});

app.use('/peerjs', peerServer);

// Account-free contacts: HTTP API plus its own websocket path. Mounted
// after PeerJS so the signaling path is known, and before the /api 404.
const contacts = createContactsService();
app.use(contacts.middleware);
contacts.attach(server);

// Four-person rooms: in-memory signaling on its own websocket path. The
// one-to-one contacts path above is untouched, and media stays
// peer-to-peer either way.
const rooms = createRoomsService();
rooms.attach(server);

// No websocket server owns unknown upgrade paths; close them here
// instead of leaving the socket hanging. Registered last, so the three
// real paths have already been claimed above.
server.on('upgrade', (req, socket) => {
  const pathname = upgradePathname(req);
  if (pathname !== signalingWsPath
    && pathname !== CONTACTS_WS_PATH
    && pathname !== ROOMS_WS_PATH) socket.destroy();
});

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// Each request can mint a real TURN credential, and this endpoint has no
// accounts to check, so the per-IP limit is what keeps it from becoming a
// free relay for strangers. The frontend asks once per room or call
// attempt -- including ones that turn out full or mistyped, and a
// destroyed Peer rebuilt on reconnect -- and silently falls back to
// STUN only when refused, so four friends behind one NAT address
// retrying could spend 20 in five minutes and then lose TURN without
// being told. 40 still caps a stranger at a trickle of short-lived
// credentials.
const allowIceRequest = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 40 });

app.get('/api/ice', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!allowIceRequest(clientIp(req))) {
    res.set('Retry-After', '300');
    return res.status(429).json({ error: 'too many requests' });
  }
  // getIceServers degrades to STUN on any Cloudflare failure; it does not throw.
  return res.json({ iceServers: await getIceServers() });
});

app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

app.get('/vendor/peerjs.min.js', (_req, res) => {
  res.sendFile(path.join(__dirname, 'node_modules', 'peerjs', 'dist', 'peerjs.min.js'));
});

app.use(express.static(WEB_DIR, { extensions: ['html'], maxAge: '5m' }));

// The frontend is a single page at / with the room code in the fragment;
// it has no deep links, so unknown paths are real 404s instead of the
// homepage in disguise.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not found' });
});
app.use((_req, res) => {
  res.status(404).type('text/plain').send('Not found\n');
});

server.listen(PORT, HOST, () => {
  console.log(`[server] listening on http://${HOST}:${PORT}`);
  console.log(`[server] signaling endpoint: /peerjs`);
});

function shutdown() {
  console.log('[server] shutting down');
  Promise.all([contacts.close(), rooms.close()])
    .finally(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
