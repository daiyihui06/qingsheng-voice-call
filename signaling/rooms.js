'use strict';

// Four-person voice rooms: signaling only, all state in memory.
//
// The VPS never touches media. This service only decides who is in a
// room -- a host approves each applicant -- and tells the newcomer which
// existing members to dial, so the browsers can build the peer-to-peer
// mesh themselves. Nothing is persisted: a restart ends every room, which
// is acceptable for a handful of friends and means there is no room data
// to leak or back up.
//
// Room codes, reconnect tokens, peer ids and nicknames are credentials or
// personal data in this design, so none of them are ever logged. Only the
// SHA-256 hash of a reconnect token is kept.

const crypto = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');
const { clientIp, createRateLimiter, isAllowedOrigin } = require('./security');
const { validateNickname } = require('./contacts');

const ROOMS_WS_PATH = '/api/rooms/ws';

// Exactly the ids the frontend mints: 16 random bytes as lowercase hex.
const PEER_ID_PATTERN = /^[0-9a-f]{32}$/;
// 32 unambiguous characters (no 0/O, 1/I) -- codes are read aloud.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{6}$`);

const DUMMY_HASH = crypto.createHash('sha256').update('').digest();

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function randomToken(bytes) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function pathnameOf(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function validatePeerId(value) {
  return typeof value === 'string' && PEER_ID_PATTERN.test(value) ? value : null;
}

// Codes are typed by hand, so case and surrounding space do not matter.
function validateCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : null;
}

function createRoomsService(options = {}) {
  const now = options.now || Date.now;
  // Four is the product, not a tunable: the mesh is six peer connections.
  const maxMembers = 4;
  const maxRooms = options.maxRooms ?? 200;
  const maxPendingPerRoom = options.maxPendingPerRoom ?? 8;
  // Twenty, like contacts: four friends behind one NAT address is four
  // sockets, and a network flap can leave the old half-open socket of
  // each of them counted alongside its replacement until the heartbeat
  // below reaps it. Ten left no room for a second flap inside a minute.
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? 20;
  const requestTimeoutMs = options.requestTimeoutMs ?? 60 * 1000;
  const disconnectGraceMs = options.disconnectGraceMs ?? 20 * 1000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 50 * 1000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10 * 1000;
  const messageRateLimit = { windowMs: 10 * 1000, max: 90, ...(options.messageRateLimit || {}) };

  const limitDefaults = {
    // Generous for friends behind one NAT address -- a whole household
    // retrying a call -- while still making code guessing hopeless:
    // 60 joins per 10 minutes against 32^6 possible codes.
    create: { windowMs: 10 * 60 * 1000, max: 20 },
    join: { windowMs: 10 * 60 * 1000, max: 60 },
    reconnect: { windowMs: 10 * 60 * 1000, max: 60 },
  };
  const limiters = {};
  for (const [name, defaults] of Object.entries(limitDefaults)) {
    limiters[name] = createRateLimiter({ ...defaults, ...((options.rateLimits || {})[name] || {}) });
  }

  // code -> { code, hostId, members: [member], pending: [request] }
  // Members and pending requests are kept in arrival order; the roster
  // order and host succession both depend on it.
  // member  = { id, nickname, peerId, tokenHash, conn, graceTimer }
  // request = { id, nickname, peerId, conn, timer }
  // A member with conn === null is inside its disconnect grace window.
  const rooms = new Map();
  const allConnections = new Set();
  const connectionsPerIp = new Map();
  let closed = false;

  function send(conn, message) {
    if (conn && conn.socket.readyState === WebSocket.OPEN) {
      try { conn.socket.send(JSON.stringify(message)); } catch { /* close handler cleans up */ }
    }
  }

  function roomError(conn, code, message) {
    send(conn, { type: 'room_error', code, message });
  }

  function invalid(conn, message = '请求无效') {
    roomError(conn, 'invalid_request', message);
  }

  function rateLimited(conn) {
    roomError(conn, 'rate_limited', '请求太频繁，请稍后再试');
  }

  function membersPayload(room) {
    return room.members.map((member) => ({
      id: member.id,
      nickname: member.nickname,
      peerId: member.peerId,
      connected: member.conn !== null,
    }));
  }

  function rosterPayload(room) {
    return { type: 'room_roster', hostId: room.hostId, members: membersPayload(room), maxMembers };
  }

  function broadcastRoster(room, exceptId) {
    const payload = rosterPayload(room);
    for (const member of room.members) {
      if (member.id !== exceptId) send(member.conn, payload);
    }
  }

  // A peer id names one member of a room. Random 128-bit ids never
  // collide by accident, so a duplicate is a member (who can see the
  // roster) trying to be dialled as somebody else.
  function peerIdTaken(room, peerId, exceptId) {
    return room.members.some((m) => m.id !== exceptId && m.peerId === peerId)
      || room.pending.some((r) => r.peerId === peerId);
  }

  // Applicants are identified to the host by request id and nickname only.
  // Their peer id is revealed to the room solely by being approved.
  function sendRequests(room) {
    const host = room.members.find((member) => member.id === room.hostId);
    if (!host) return;
    send(host.conn, {
      type: 'room_requests',
      requests: room.pending.map((request) => ({ id: request.id, nickname: request.nickname })),
    });
  }

  function joinedPayload(room, member, reconnectToken, dialMemberIds) {
    return {
      type: 'room_joined',
      code: room.code,
      memberId: member.id,
      reconnectToken,
      hostId: room.hostId,
      members: membersPayload(room),
      maxMembers,
      dialMemberIds,
    };
  }

  function newRoomCode() {
    let code;
    do {
      code = Array.from(
        { length: 6 },
        () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)],
      ).join('');
    } while (rooms.has(code));
    return code;
  }

  function newId(room) {
    let id = randomToken(16);
    while (room.members.some((m) => m.id === id) || room.pending.some((r) => r.id === id)) {
      id = randomToken(16);
    }
    return id;
  }

  // One websocket is at most one member or one applicant. Detaching first
  // is what makes a later close event for that socket a no-op, so a
  // replaced or departed connection can never start a grace window.
  function detach(conn) {
    conn.roomCode = null;
    conn.memberId = null;
    conn.requestId = null;
  }

  function removePending(room, request) {
    const at = room.pending.indexOf(request);
    if (at < 0) return false;
    room.pending.splice(at, 1);
    if (request.timer) clearTimeout(request.timer);
    request.timer = null;
    if (request.conn && request.conn.requestId === request.id) detach(request.conn);
    return true;
  }

  // The last member going away deletes the room at once. Applicants who
  // were still waiting are told rather than left waiting for a host who
  // no longer exists.
  function destroyRoom(room) {
    rooms.delete(room.code);
    for (const request of [...room.pending]) {
      removePending(room, request);
      roomError(request.conn, 'room_not_found', '房间已关闭');
    }
  }

  // Shared by an explicit leave and an expired grace window. The caller
  // has already detached any live connection, so the departing member is
  // never among the recipients below.
  function removeMember(room, member) {
    const at = room.members.indexOf(member);
    if (at < 0) return;
    room.members.splice(at, 1);
    if (member.graceTimer) clearTimeout(member.graceTimer);
    member.graceTimer = null;
    member.conn = null;
    if (room.members.length === 0) {
      destroyRoom(room);
      return;
    }
    // Earliest remaining member succeeds, even one inside its grace
    // window: it either reconnects as host or expires and hands over
    // again, and pending requests outlive both.
    if (room.hostId === member.id) room.hostId = room.members[0].id;
    broadcastRoster(room);
    // Always, not only on succession: a new host needs the list, and a
    // continuing host seeing the same list again costs nothing.
    sendRequests(room);
  }

  function addMember(room, { nickname, peerId, conn }) {
    const reconnectToken = randomToken(32);
    const member = {
      id: newId(room),
      nickname,
      peerId,
      tokenHash: sha256(reconnectToken),
      conn,
      graceTimer: null,
    };
    room.members.push(member);
    conn.roomCode = room.code;
    conn.memberId = member.id;
    conn.requestId = null;
    return { member, reconnectToken };
  }

  function handleCreate(conn, message) {
    const nickname = validateNickname(message.nickname);
    const peerId = validatePeerId(message.peerId);
    if (!nickname) return invalid(conn, '昵称需为 1–24 个字符');
    if (!peerId) return invalid(conn);
    if (!limiters.create(conn.ip, now())) return rateLimited(conn);
    if (rooms.size >= maxRooms) return roomError(conn, 'server_full', '房间已满，请稍后再试');

    const room = { code: newRoomCode(), hostId: null, members: [], pending: [] };
    rooms.set(room.code, room);
    const { member, reconnectToken } = addMember(room, { nickname, peerId, conn });
    room.hostId = member.id;
    return send(conn, joinedPayload(room, member, reconnectToken, []));
  }

  function handleJoin(conn, message) {
    const code = validateCode(message.code);
    const nickname = validateNickname(message.nickname);
    const peerId = validatePeerId(message.peerId);
    if (!code || !nickname || !peerId) return invalid(conn, '房间码或昵称无效');
    // Counted before the lookup, so probing for live codes is what the
    // limit actually measures.
    if (!limiters.join(conn.ip, now())) return rateLimited(conn);
    const room = rooms.get(code);
    if (!room) return roomError(conn, 'room_not_found', '房间不存在');
    // Members inside their grace window still hold their seat.
    if (room.members.length >= maxMembers) return roomError(conn, 'room_full', '房间已满');
    if (room.pending.length >= maxPendingPerRoom) {
      return roomError(conn, 'too_many_requests', '等待加入的人太多，请稍后再试');
    }
    if (peerIdTaken(room, peerId)) return invalid(conn);

    const request = { id: newId(room), nickname, peerId, conn, timer: null };
    request.timer = setTimeout(() => {
      if (rooms.get(room.code) !== room || !removePending(room, request)) return;
      roomError(conn, 'request_timeout', '加入申请已超时');
      sendRequests(room);
    }, requestTimeoutMs);
    if (request.timer.unref) request.timer.unref();
    room.pending.push(request);
    conn.roomCode = room.code;
    conn.requestId = request.id;
    // Waiting, and nothing about who is inside: the roster is for members.
    send(conn, { type: 'room_waiting', code: room.code });
    return sendRequests(room);
  }

  function handleReconnect(conn, message) {
    const peerId = validatePeerId(message.peerId);
    if (!peerId) return invalid(conn);
    if (!limiters.reconnect(conn.ip, now())) return rateLimited(conn);
    const code = validateCode(message.code);
    const room = code ? rooms.get(code) : null;
    const member = room && typeof message.memberId === 'string'
      ? room.members.find((m) => m.id === message.memberId)
      : null;
    // Unknown room, unknown member and wrong token are one answer, and
    // the comparison runs against a dummy hash when there is no member
    // so the failure paths do the same work.
    const presented = sha256(typeof message.reconnectToken === 'string' ? message.reconnectToken : '');
    const matches = crypto.timingSafeEqual(presented, member ? member.tokenHash : DUMMY_HASH);
    const ok = Boolean(member) && typeof message.reconnectToken === 'string' && matches;
    if (!ok) return roomError(conn, 'reconnect_failed', '重连失败，房间可能已关闭');
    if (peerIdTaken(room, peerId, member.id)) return invalid(conn);

    if (member.graceTimer) clearTimeout(member.graceTimer);
    member.graceTimer = null;
    const previous = member.conn;
    if (previous && previous !== conn) {
      // Newest connection wins; detach before closing so the old close
      // handler cannot mark the member disconnected.
      detach(previous);
      previous.socket.close(4001, 'replaced');
    }
    member.conn = conn;
    member.peerId = peerId;
    conn.roomCode = room.code;
    conn.memberId = member.id;
    conn.requestId = null;
    // Rotated on every reconnect: a token that was copied somewhere is
    // worth at most one use, and using it locks the copy out.
    const reconnectToken = randomToken(32);
    member.tokenHash = sha256(reconnectToken);
    const dialMemberIds = room.members.filter((m) => m.id !== member.id).map((m) => m.id);
    // The others hear the (possibly new) peer id before the returning
    // member is told to dial them. Delivery across sockets is still
    // not ordered, so the frontend also holds an early call briefly
    // instead of refusing it; this just gives the roster a head start.
    broadcastRoster(room, member.id);
    send(conn, joinedPayload(room, member, reconnectToken, dialMemberIds));
    send(conn, rosterPayload(room));
    // Requests may have arrived while the host was away.
    if (room.hostId === member.id) sendRequests(room);
    return undefined;
  }

  // Only the host decides, and only about a request that is still pending.
  // Anything else -- a member trying, a request that just timed out, a
  // double click -- is silently ignored rather than turned into an error
  // the frontend would have to explain mid-call.
  function hostDecision(conn, message) {
    const room = rooms.get(conn.roomCode);
    if (!room || !conn.memberId || room.hostId !== conn.memberId) return null;
    if (typeof message.requestId !== 'string') return null;
    const request = room.pending.find((r) => r.id === message.requestId);
    return request ? { room, request } : null;
  }

  function handleApprove(conn, message) {
    const decision = hostDecision(conn, message);
    if (!decision) return;
    const { room, request } = decision;
    const applicant = request.conn;
    if (room.members.length >= maxMembers) {
      // The room filled up while this request waited. That is the same
      // outcome as joining a full room, and the request is spent.
      removePending(room, request);
      roomError(applicant, 'room_full', '房间已满');
      // The host too: otherwise the applicant simply vanishes from
      // the list with no explanation. The frontend shows this in the
      // room; it does not throw the host out.
      roomError(conn, 'room_full', '房间已满');
      sendRequests(room);
      return;
    }
    const dialMemberIds = room.members.map((m) => m.id);
    const { nickname, peerId } = request;
    removePending(room, request);
    const { member, reconnectToken } = addMember(room, { nickname, peerId, conn: applicant });
    // Roster to the people already inside first, so they know the
    // newcomer's peer id before the newcomer is told to dial them
    // (the frontend also holds an early call briefly, since delivery
    // across sockets is not ordered). Then joined, then the same
    // roster for the newcomer, then the host's remaining requests.
    broadcastRoster(room, member.id);
    send(applicant, joinedPayload(room, member, reconnectToken, dialMemberIds));
    send(applicant, rosterPayload(room));
    sendRequests(room);
  }

  function handleReject(conn, message) {
    const decision = hostDecision(conn, message);
    if (!decision) return;
    const { room, request } = decision;
    const applicant = request.conn;
    removePending(room, request);
    send(applicant, { type: 'room_rejected', message: '房主拒绝了加入申请' });
    sendRequests(room);
  }

  function handleLeave(conn) {
    const room = rooms.get(conn.roomCode);
    if (!room) {
      detach(conn);
      return;
    }
    if (conn.requestId) {
      const request = room.pending.find((r) => r.id === conn.requestId);
      if (request && removePending(room, request)) sendRequests(room);
      else detach(conn);
      return;
    }
    const member = room.members.find((m) => m.id === conn.memberId);
    // The connection stays open and idle: the frontend closes it when it
    // is done, and leaving one room to join another needs no new socket.
    detach(conn);
    if (!member) return;
    if (member.conn === conn) member.conn = null;
    removeMember(room, member);
  }

  function handleMessage(conn, message) {
    switch (message.type) {
      case 'ping':
        return send(conn, { type: 'pong' });
      case 'room_create':
      case 'room_join':
      case 'room_reconnect': {
        if (conn.roomCode) return invalid(conn, '已经在房间中');
        if (message.type === 'room_create') return handleCreate(conn, message);
        if (message.type === 'room_join') return handleJoin(conn, message);
        return handleReconnect(conn, message);
      }
      case 'room_approve':
        return handleApprove(conn, message);
      case 'room_reject':
        return handleReject(conn, message);
      case 'room_leave':
        return handleLeave(conn);
      default:
        return invalid(conn);
    }
  }

  function onDisconnect(conn) {
    const room = rooms.get(conn.roomCode);
    const { memberId, requestId } = conn;
    detach(conn);
    if (!room) return;
    if (requestId) {
      // An applicant has no seat to hold, so no grace window.
      const request = room.pending.find((r) => r.id === requestId);
      if (request && removePending(room, request)) sendRequests(room);
      return;
    }
    const member = room.members.find((m) => m.id === memberId);
    if (!member || member.conn !== conn) return;
    member.conn = null;
    broadcastRoster(room);
    member.graceTimer = setTimeout(() => {
      member.graceTimer = null;
      if (rooms.get(room.code) !== room || member.conn !== null) return;
      removeMember(room, member);
    }, disconnectGraceMs);
    if (member.graceTimer.unref) member.graceTimer.unref();
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
  wss.on('error', (err) => {
    console.error('[rooms] websocket error:', err && err.message);
  });

  function onConnection(socket, req) {
    const conn = {
      socket,
      ip: clientIp(req),
      roomCode: null,
      memberId: null,
      requestId: null,
      closed: false,
      lastSeen: now(),
      allowMessage: createRateLimiter(messageRateLimit),
    };
    allConnections.add(conn);

    socket.on('error', () => { /* close handler cleans up */ });
    socket.on('pong', () => { conn.lastSeen = now(); });
    socket.on('message', (data, isBinary) => {
      conn.lastSeen = now();
      if (!conn.allowMessage('connection', now())) {
        socket.close(1008, 'too many messages');
        return;
      }
      let message = null;
      if (!isBinary) {
        try { message = JSON.parse(data.toString('utf8')); } catch { message = null; }
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)
        || typeof message.type !== 'string') {
        invalid(conn);
        return;
      }
      try {
        handleMessage(conn, message);
      } catch (err) {
        // Message only, never the frame: it carries codes and tokens.
        console.error('[rooms] message error:', err && err.message);
      }
    });
    socket.once('close', () => {
      if (conn.closed) return;
      conn.closed = true;
      allConnections.delete(conn);
      if (!closed) onDisconnect(conn);
    });
  }

  wss.on('connection', onConnection);

  let upgradeServer = null;
  function onUpgrade(req, socket, head) {
    if (pathnameOf(req) !== ROOMS_WS_PATH) return; // not ours: leave it alone
    const reject = (status, text) => {
      try {
        socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n`);
      } catch { /* socket already gone */ }
      socket.destroy();
    };
    if (!isAllowedOrigin(req.headers.origin)) return reject(403, 'Forbidden');
    const ip = clientIp(req);
    if ((connectionsPerIp.get(ip) || 0) >= maxConnectionsPerIp) return reject(429, 'Too Many Requests');
    connectionsPerIp.set(ip, (connectionsPerIp.get(ip) || 0) + 1);
    // Decrement on the raw socket so a failed handshake cannot leak a slot.
    socket.once('close', () => {
      const remaining = (connectionsPerIp.get(ip) || 1) - 1;
      if (remaining > 0) connectionsPerIp.set(ip, remaining);
      else connectionsPerIp.delete(ip);
    });
    return wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  }

  function attach(server) {
    if (upgradeServer) throw new Error('rooms websocket already attached');
    upgradeServer = server;
    server.on('upgrade', onUpgrade);
  }

  // A phone that vanishes without a close frame (network switch,
  // tunnel drop) would otherwise hold its seat -- and a per-IP slot --
  // until TCP gave up, far beyond the 20-second grace the room is
  // designed around. Server ping frames are answered by the browser's
  // network stack even when its timers are throttled in the
  // background, which the frontend's own 20-second JSON ping is not;
  // either one counts as seen. Termination runs the normal close
  // handler, so a member still gets its grace window and an applicant
  // is simply dropped.
  const heartbeat = setInterval(() => {
    const at = now();
    for (const conn of [...allConnections]) {
      if (at - conn.lastSeen > heartbeatTimeoutMs) {
        try { conn.socket.terminate(); } catch { /* already gone */ }
      } else if (conn.socket.readyState === WebSocket.OPEN) {
        try { conn.socket.ping(); } catch { /* close handler cleans up */ }
      }
    }
  }, heartbeatIntervalMs);
  if (heartbeat.unref) heartbeat.unref();

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(heartbeat);
    if (upgradeServer) {
      upgradeServer.removeListener('upgrade', onUpgrade);
      upgradeServer = null;
    }
    for (const room of rooms.values()) {
      for (const member of room.members) {
        if (member.graceTimer) clearTimeout(member.graceTimer);
      }
      for (const request of room.pending) {
        if (request.timer) clearTimeout(request.timer);
      }
    }
    rooms.clear();
    for (const conn of [...allConnections]) {
      try { conn.socket.terminate(); } catch { /* already gone */ }
    }
    return new Promise((resolve) => wss.close(() => resolve()));
  }

  return { attach, close, wsPath: ROOMS_WS_PATH };
}

module.exports = { createRoomsService, ROOMS_WS_PATH };
