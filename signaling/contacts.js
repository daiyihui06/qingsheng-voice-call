'use strict';

// Account-free contacts for a small circle of friends.
//
// Identity is a random id + secret minted at registration and kept by the
// browser; the server stores only SHA-256 hashes of secrets, invite tokens
// and websocket tickets. Nothing here ever logs an id, secret, token,
// ticket or peer id -- in this design those values *are* the credentials.
//
// State is one JSON file (atomic replace, 0600). That is deliberate: the
// service is for a handful of friends, and a file the owner can back up
// with the rest of the deployment beats running a database. A corrupt
// file is a hard startup error, never a silent reset to empty.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');
const { clientIp, createRateLimiter, isAllowedOrigin } = require('./security');

const CONTACTS_WS_PATH = '/api/contacts/ws';
const MAX_BODY_BYTES = 4 * 1024;

// 16 random bytes (128 bits) as base64url; secrets/tokens/tickets are 32.
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// PeerJS ids we mint are UUID-like; allow a little room, reject anything
// that could smuggle whitespace, slashes or control characters through.
const PEER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;

const DUMMY_HASH = crypto.createHash('sha256').update('').digest();

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function badRequest(code = 'invalid_request', message = '请求无效') {
  return new HttpError(400, code, message);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function randomToken(bytes) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function validateNickname(value) {
  if (typeof value !== 'string') return null;
  const nickname = value.trim();
  const chars = [...nickname];
  if (chars.length < 1 || chars.length > 24) return null;
  if (CONTROL_PATTERN.test(nickname)) return null;
  // Reject lone surrogates, which JSON can carry but text should not.
  if (chars.some((ch) => ch.codePointAt(0) >= 0xd800 && ch.codePointAt(0) <= 0xdfff)) return null;
  return nickname;
}

function pathnameOf(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function createContactsService(options = {}) {
  // Production runs under systemd ProtectSystem=strict with a
  // StateDirectory, so honor STATE_DIRECTORY when systemd provides one.
  // CONTACTS_DATA_FILE still wins for explicit deployments and tests.
  const stateDirectory = process.env.STATE_DIRECTORY
    ? process.env.STATE_DIRECTORY.split(path.delimiter)[0]
    : '';
  const dataFile = options.dataFile
    || process.env.CONTACTS_DATA_FILE
    || (stateDirectory ? path.join(stateDirectory, 'contacts.json') : '')
    || path.join(__dirname, '..', 'data', 'contacts.json');
  const now = options.now || Date.now;
  const inviteTtlMs = options.inviteTtlMs ?? 24 * 60 * 60 * 1000;
  const ticketTtlMs = options.ticketTtlMs ?? 30 * 1000;
  const authTimeoutMs = options.authTimeoutMs ?? 5 * 1000;
  const ringTimeoutMs = options.ringTimeoutMs ?? 45 * 1000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 50 * 1000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10 * 1000;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? 20;
  const maxUsers = options.maxUsers ?? 1000;
  const maxContactsPerUser = options.maxContactsPerUser ?? 200;
  const maxInvitesPerUser = options.maxInvitesPerUser ?? 20;
  const messageRateLimit = { windowMs: 10 * 1000, max: 90, ...(options.messageRateLimit || {}) };

  const limitDefaults = {
    // Generous for friends behind one NAT address, still a ceiling for abuse.
    ip: { windowMs: 5 * 60 * 1000, max: 600 },
    register: { windowMs: 60 * 60 * 1000, max: 20 },
    preview: { windowMs: 5 * 60 * 1000, max: 60 },
    accept: { windowMs: 5 * 60 * 1000, max: 30 },
    user: { windowMs: 5 * 60 * 1000, max: 300 },
    invite: { windowMs: 60 * 60 * 1000, max: 30 },
    ticket: { windowMs: 5 * 60 * 1000, max: 120 },
  };
  const limiters = {};
  for (const [name, defaults] of Object.entries(limitDefaults)) {
    limiters[name] = createRateLimiter({ ...defaults, ...((options.rateLimits || {})[name] || {}) });
  }
  function checkLimit(name, key) {
    if (!limiters[name](key, now())) {
      throw new HttpError(429, 'rate_limited', '请求太频繁，请稍后再试');
    }
  }

  // ---- persistence -------------------------------------------------------

  function corrupt(reason) {
    return new Error(`Contacts data file is corrupt (${reason}); refusing to start rather than discard it: ${dataFile}`);
  }

  function validateState(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw corrupt('not an object');
    if (data.version !== 1) throw corrupt('unknown version');
    if (!data.users || typeof data.users !== 'object' || Array.isArray(data.users)) throw corrupt('users');
    if (!data.invites || typeof data.invites !== 'object' || Array.isArray(data.invites)) throw corrupt('invites');
    for (const [id, user] of Object.entries(data.users)) {
      if (!ID_PATTERN.test(id) || !user || typeof user !== 'object' || user.id !== id) throw corrupt('user id');
      if (validateNickname(user.nickname) !== user.nickname) throw corrupt('nickname');
      if (typeof user.secretHash !== 'string' || !HASH_PATTERN.test(user.secretHash)) throw corrupt('secret hash');
      if (!Array.isArray(user.contacts) || user.contacts.some((c) => typeof c !== 'string' || !ID_PATTERN.test(c))) {
        throw corrupt('contacts');
      }
      if (new Set(user.contacts).size !== user.contacts.length || user.contacts.includes(id)) throw corrupt('contacts');
    }
    for (const user of Object.values(data.users)) {
      for (const contactId of user.contacts) {
        const other = data.users[contactId];
        if (!other || !other.contacts.includes(user.id)) throw corrupt('contacts are not mutual');
      }
    }
    for (const [hash, invite] of Object.entries(data.invites)) {
      if (!HASH_PATTERN.test(hash) || !invite || typeof invite !== 'object') throw corrupt('invite');
      if (!data.users[invite.inviterId]) throw corrupt('invite inviter');
      if (!Number.isFinite(invite.expiresAt)) throw corrupt('invite expiry');
    }
    return data;
  }

  function ensureDataDir() {
    const dir = path.dirname(dataFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* e.g. a data file directly in /tmp */ }
    return dir;
  }

  function load() {
    if (!fs.existsSync(dataFile)) return { version: 1, users: {}, invites: {} };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    } catch {
      throw corrupt('invalid JSON');
    }
    return validateState(parsed);
  }

  let state = load();

  function save() {
    const dir = ensureDataDir();
    const tmp = path.join(dir, `.contacts.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, dataFile);
      fs.chmodSync(dataFile, 0o600);
      // Best effort: make the rename itself durable where supported.
      try {
        const dirFd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      } catch { /* some filesystems do not fsync directories */ }
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* already renamed or never created */ }
      throw err;
    }
  }

  // Mutate + persist as one step: if the write (or the mutation) fails,
  // in-memory state rolls back so it never diverges from disk.
  function commit(mutator) {
    const before = structuredClone(state);
    try {
      const result = mutator();
      save();
      return result;
    } catch (err) {
      state = before;
      throw err;
    }
  }

  function pruneExpiredInvites() {
    const at = now();
    let changed = false;
    for (const [hash, invite] of Object.entries(state.invites)) {
      if (invite.expiresAt <= at) {
        delete state.invites[hash];
        changed = true;
      }
    }
    return changed;
  }

  if (pruneExpiredInvites()) save();

  // ---- live connections and calls ---------------------------------------

  const connections = new Map(); // userId -> connection (newest only)
  const allConnections = new Set();
  const connectionsPerIp = new Map();
  const tickets = new Map(); // sha256(ticket) -> { userId, expiresAt }
  const calls = new Map(); // callId -> call
  const callByUser = new Map(); // userId -> callId

  function contactsOf(user) {
    return user.contacts
      .map((id) => state.users[id])
      .filter(Boolean)
      .map((contact) => ({ id: contact.id, nickname: contact.nickname, online: connections.has(contact.id) }))
      .sort((a, b) => a.nickname.localeCompare(b.nickname, 'zh-Hans-CN') || a.id.localeCompare(b.id));
  }

  function mePayload(user) {
    return { id: user.id, nickname: user.nickname, contacts: contactsOf(user) };
  }

  function send(conn, message) {
    if (conn && conn.socket.readyState === WebSocket.OPEN) {
      try { conn.socket.send(JSON.stringify(message)); } catch { /* close handler cleans up */ }
    }
  }

  function sendTo(userId, message) {
    send(connections.get(userId), message);
  }

  function pushContacts(userId) {
    const user = state.users[userId];
    if (user) sendTo(userId, { type: 'contacts', contacts: contactsOf(user) });
  }

  function notifyPresence(userId, online) {
    const user = state.users[userId];
    if (!user) return;
    for (const contactId of user.contacts) sendTo(contactId, { type: 'presence', id: userId, online });
  }

  function removeCall(call) {
    if (call.timer) clearTimeout(call.timer);
    calls.delete(call.id);
    if (callByUser.get(call.callerId) === call.id) callByUser.delete(call.callerId);
    if (callByUser.get(call.calleeId) === call.id) callByUser.delete(call.calleeId);
  }

  function callError(conn, code, message, callId) {
    const payload = { type: 'call_error', code, message };
    if (typeof callId === 'string' && ID_PATTERN.test(callId)) payload.callId = callId;
    send(conn, payload);
  }

  function endCallBetween(a, b) {
    const call = calls.get(callByUser.get(a));
    if (!call || (call.callerId !== b && call.calleeId !== b)) return;
    removeCall(call);
    sendTo(a, { type: 'call_ended', callId: call.id });
    sendTo(b, { type: 'call_ended', callId: call.id });
  }

  // ---- HTTP --------------------------------------------------------------

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          // Keep draining a little so the 413 can be delivered, but do
          // not let an endless body hold the socket forever.
          if (size > 64 * 1024) req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return reject(new HttpError(413, 'body_too_large', '请求过大'));
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) return resolve({});
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          return reject(new HttpError(415, 'unsupported_media_type', '请使用 JSON'));
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return reject(badRequest('invalid_json', 'JSON 无效'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(badRequest());
        return resolve(parsed);
      });
      req.on('error', () => reject(badRequest()));
      req.on('aborted', () => reject(badRequest()));
    });
  }

  function authenticate(req) {
    const id = req.headers['x-voice-id'];
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(String(req.headers.authorization || ''));
    const user = typeof id === 'string' && ID_PATTERN.test(id) ? state.users[id] : null;
    // Compare against a dummy hash when the id is unknown so the failure
    // path does the same work either way.
    const presented = match ? crypto.createHash('sha256').update(match[1], 'utf8').digest() : DUMMY_HASH;
    const expected = user ? Buffer.from(user.secretHash, 'hex') : DUMMY_HASH;
    const ok = Boolean(user && match) && crypto.timingSafeEqual(presented, expected);
    if (!ok) throw new HttpError(401, 'unauthorized', '身份无效，请重新注册或恢复');
    checkLimit('user', user.id);
    return user;
  }

  function lookupInvite(token) {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw badRequest('invalid_token', '邀请无效');
    const hash = sha256Hex(token);
    const invite = state.invites[hash];
    // Expired, consumed and never-existed are one answer.
    if (!invite || invite.expiresAt <= now() || !state.users[invite.inviterId]) {
      throw new HttpError(404, 'invite_invalid', '邀请无效或已过期');
    }
    return { hash, invite };
  }

  async function handleHttp(req, res) {
    let pathname = pathnameOf(req);
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
    const method = req.method || 'GET';
    const ip = clientIp(req);

    if (!isAllowedOrigin(req.headers.origin)) {
      throw new HttpError(403, 'forbidden_origin', '来源不允许');
    }
    checkLimit('ip', ip);
    if (pruneExpiredInvites()) save();

    const deleteMatch = /^\/api\/contacts\/([^/]+)$/.exec(pathname);
    const known = [
      '/api/contacts/register',
      '/api/contacts/me',
      '/api/contacts/invites',
      '/api/contacts/invites/preview',
      '/api/contacts/invites/accept',
      '/api/contacts/ws-ticket',
    ].includes(pathname) || (deleteMatch && !pathname.startsWith('/api/contacts/invites'));
    if (!known) throw new HttpError(404, 'not_found', '未找到');

    if (pathname === '/api/contacts/register' && method === 'POST') {
      checkLimit('register', ip);
      const body = await readBody(req);
      const nickname = validateNickname(body.nickname);
      if (!nickname) throw badRequest('invalid_nickname', '昵称需为 1–24 个字符');
      if (Object.keys(state.users).length >= maxUsers) {
        throw new HttpError(503, 'registration_closed', '注册已满');
      }
      let id = randomToken(16);
      while (state.users[id]) id = randomToken(16);
      const secret = randomToken(32);
      commit(() => {
        state.users[id] = {
          id,
          nickname,
          secretHash: sha256Hex(secret),
          contacts: [],
          createdAt: now(),
        };
      });
      return sendJson(res, 201, { id, secret, nickname });
    }

    if (pathname === '/api/contacts/me' && method === 'GET') {
      return sendJson(res, 200, mePayload(authenticate(req)));
    }

    if (pathname === '/api/contacts/me' && method === 'PATCH') {
      const user = authenticate(req);
      const body = await readBody(req);
      const nickname = validateNickname(body.nickname);
      if (!nickname) throw badRequest('invalid_nickname', '昵称需为 1–24 个字符');
      commit(() => { state.users[user.id].nickname = nickname; });
      const updated = state.users[user.id];
      pushContacts(user.id);
      for (const contactId of updated.contacts) pushContacts(contactId);
      return sendJson(res, 200, mePayload(updated));
    }

    if (pathname === '/api/contacts/invites' && method === 'POST') {
      const user = authenticate(req);
      checkLimit('invite', user.id);
      await readBody(req);
      const outstanding = Object.values(state.invites).filter((i) => i.inviterId === user.id).length;
      if (outstanding >= maxInvitesPerUser) {
        throw new HttpError(429, 'too_many_invites', '未使用的邀请太多，请稍后再试');
      }
      const token = randomToken(32);
      const expiresAt = now() + inviteTtlMs;
      commit(() => {
        state.invites[sha256Hex(token)] = { inviterId: user.id, expiresAt, createdAt: now() };
      });
      return sendJson(res, 201, { token, expiresAt: new Date(expiresAt).toISOString() });
    }

    if (pathname === '/api/contacts/invites/preview' && method === 'POST') {
      checkLimit('preview', ip);
      const body = await readBody(req);
      const { invite } = lookupInvite(body.token);
      // Nickname only: a preview must not hand out the inviter's id.
      return sendJson(res, 200, {
        nickname: state.users[invite.inviterId].nickname,
        expiresAt: new Date(invite.expiresAt).toISOString(),
      });
    }

    if (pathname === '/api/contacts/invites/accept' && method === 'POST') {
      checkLimit('accept', ip);
      const user = authenticate(req);
      const body = await readBody(req);
      const { hash, invite } = lookupInvite(body.token);
      const inviterId = invite.inviterId;
      if (inviterId === user.id) throw badRequest('self_invite', '不能接受自己的邀请');
      const inviter = state.users[inviterId];
      const already = user.contacts.includes(inviterId);
      if (!already && (user.contacts.length >= maxContactsPerUser || inviter.contacts.length >= maxContactsPerUser)) {
        throw new HttpError(409, 'too_many_contacts', '联系人已满');
      }
      commit(() => {
        // Single use even when already contacts.
        delete state.invites[hash];
        if (!state.users[user.id].contacts.includes(inviterId)) {
          state.users[user.id].contacts.push(inviterId);
          state.users[inviterId].contacts.push(user.id);
        }
      });
      pushContacts(user.id);
      pushContacts(inviterId);
      const me = state.users[user.id];
      return sendJson(res, 200, {
        contact: {
          id: inviterId,
          nickname: state.users[inviterId].nickname,
          online: connections.has(inviterId),
        },
        contacts: contactsOf(me),
      });
    }

    if (pathname === '/api/contacts/ws-ticket' && method === 'POST') {
      const user = authenticate(req);
      checkLimit('ticket', user.id);
      await readBody(req);
      const at = now();
      for (const [hash, ticket] of tickets) {
        if (ticket.expiresAt <= at) tickets.delete(hash);
      }
      const mine = [...tickets.entries()].filter(([, t]) => t.userId === user.id);
      while (mine.length >= 5) tickets.delete(mine.shift()[0]);
      const ticket = randomToken(32);
      tickets.set(sha256Hex(ticket), { userId: user.id, expiresAt: at + ticketTtlMs });
      return sendJson(res, 200, { ticket });
    }

    if (deleteMatch && method === 'DELETE'
      && !['register', 'me', 'invites', 'ws-ticket', 'ws'].includes(deleteMatch[1])) {
      const user = authenticate(req);
      const contactId = deleteMatch[1];
      if (!ID_PATTERN.test(contactId)) throw badRequest('invalid_id', '联系人无效');
      // Not a contact and does not exist are one answer.
      if (!user.contacts.includes(contactId)) throw new HttpError(404, 'not_found', '联系人不存在');
      commit(() => {
        state.users[user.id].contacts = state.users[user.id].contacts.filter((c) => c !== contactId);
        if (state.users[contactId]) {
          state.users[contactId].contacts = state.users[contactId].contacts.filter((c) => c !== user.id);
        }
      });
      endCallBetween(user.id, contactId);
      pushContacts(user.id);
      pushContacts(contactId);
      return sendJson(res, 200, { ok: true, contacts: contactsOf(state.users[user.id]) });
    }

    throw new HttpError(405, 'method_not_allowed', '方法不允许');
  }

  function middleware(req, res, next) {
    const pathname = pathnameOf(req);
    if (pathname !== '/api/contacts' && !pathname.startsWith('/api/contacts/')) {
      if (next) return next();
      return sendJson(res, 404, { error: 'not_found', message: '未找到' });
    }
    res.setHeader('Cache-Control', 'no-store');
    // Same-origin in production; the allowlist also covers local and
    // Capacitor origins, whose browsers preflight the Authorization header.
    if (req.headers.origin && isAllowedOrigin(req.headers.origin)) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Voice-Id');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      if (!isAllowedOrigin(req.headers.origin)) {
        return sendJson(res, 403, { error: 'forbidden_origin', message: '来源不允许' });
      }
      res.writeHead(204);
      return res.end();
    }
    return handleHttp(req, res).catch((err) => {
      if (res.headersSent || res.writableEnded) return;
      if (err instanceof HttpError) {
        if (err.status === 429) res.setHeader('Retry-After', '60');
        return sendJson(res, err.status, { error: err.code, message: err.message });
      }
      // Message only, never the request: headers and body carry credentials.
      console.error('[contacts] error:', err && err.message);
      return sendJson(res, 500, { error: 'internal_error', message: '服务器错误' });
    });
  }

  // ---- websocket ---------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
  wss.on('error', (err) => {
    console.error('[contacts] websocket error:', err && err.message);
  });

  function handleCallRequest(conn, message) {
    const user = state.users[conn.userId];
    if (!user) return;
    if (typeof message.to !== 'string' || !ID_PATTERN.test(message.to)
      || typeof message.peerId !== 'string' || !PEER_ID_PATTERN.test(message.peerId)) {
      return callError(conn, 'invalid_request', '呼叫请求无效');
    }
    // Non-contact, self and unknown are one answer, and reveal no presence.
    if (!user.contacts.includes(message.to) || !state.users[message.to]) {
      return callError(conn, 'not_contact', '对方不是你的联系人');
    }
    if (callByUser.has(conn.userId) || callByUser.has(message.to)) {
      return callError(conn, 'busy', '正忙，请稍后再试');
    }
    if (!connections.has(message.to)) return callError(conn, 'offline', '对方不在线');

    let id = randomToken(16);
    while (calls.has(id)) id = randomToken(16);
    const call = {
      id,
      callerId: conn.userId,
      calleeId: message.to,
      callerPeerId: message.peerId,
      status: 'ringing',
      timer: null,
    };
    call.timer = setTimeout(() => {
      if (calls.get(id) !== call || call.status !== 'ringing') return;
      removeCall(call);
      sendTo(call.callerId, { type: 'call_timeout', callId: id });
      sendTo(call.calleeId, { type: 'call_timeout', callId: id });
    }, ringTimeoutMs);
    if (call.timer.unref) call.timer.unref();
    calls.set(id, call);
    callByUser.set(call.callerId, id);
    callByUser.set(call.calleeId, id);
    send(conn, { type: 'call_ringing', callId: id, to: call.calleeId });
    sendTo(call.calleeId, {
      type: 'incoming_call',
      callId: id,
      from: { id: user.id, nickname: user.nickname },
      peerId: call.callerPeerId,
    });
    return undefined;
  }

  function participantCall(conn, message) {
    if (typeof message.callId !== 'string' || !ID_PATTERN.test(message.callId)) return null;
    const call = calls.get(message.callId);
    if (!call || (call.callerId !== conn.userId && call.calleeId !== conn.userId)) return null;
    return call;
  }

  function handleMessage(conn, message) {
    switch (message.type) {
      case 'ping':
        return send(conn, { type: 'pong' });
      case 'call_request':
        return handleCallRequest(conn, message);
      case 'call_accept': {
        const call = participantCall(conn, message);
        if (!call) return callError(conn, 'call_not_found', '通话不存在', message.callId);
        if (typeof message.peerId !== 'string' || !PEER_ID_PATTERN.test(message.peerId)) {
          return callError(conn, 'invalid_request', '呼叫请求无效', call.id);
        }
        if (call.calleeId !== conn.userId || call.status !== 'ringing') {
          return callError(conn, 'invalid_call_state', '通话状态无效', call.id);
        }
        clearTimeout(call.timer);
        call.timer = null;
        call.status = 'active';
        call.calleePeerId = message.peerId;
        return sendTo(call.callerId, { type: 'call_accepted', callId: call.id, peerId: message.peerId });
      }
      case 'call_reject': {
        const call = participantCall(conn, message);
        if (!call) return callError(conn, 'call_not_found', '通话不存在', message.callId);
        if (call.calleeId !== conn.userId || call.status !== 'ringing') {
          return callError(conn, 'invalid_call_state', '通话状态无效', call.id);
        }
        removeCall(call);
        return sendTo(call.callerId, { type: 'call_rejected', callId: call.id });
      }
      case 'call_cancel': {
        const call = participantCall(conn, message);
        if (!call) return callError(conn, 'call_not_found', '通话不存在', message.callId);
        if (call.callerId !== conn.userId || call.status !== 'ringing') {
          return callError(conn, 'invalid_call_state', '通话状态无效', call.id);
        }
        removeCall(call);
        return sendTo(call.calleeId, { type: 'call_cancelled', callId: call.id });
      }
      case 'call_end': {
        // Idempotent and silent for unknown calls: after a peer drops its
        // websocket mid-call the media may live on, and the eventual
        // hang-up must not produce a spurious error.
        const call = participantCall(conn, message);
        if (!call) return undefined;
        const other = call.callerId === conn.userId ? call.calleeId : call.callerId;
        removeCall(call);
        return sendTo(other, { type: 'call_ended', callId: call.id });
      }
      default:
        return undefined; // unknown / malformed: ignore, never crash
    }
  }

  function authenticateSocket(conn, message) {
    if (!message || message.type !== 'auth'
      || typeof message.ticket !== 'string' || !TOKEN_PATTERN.test(message.ticket)) {
      conn.socket.close(4003, 'unauthorized');
      return;
    }
    const hash = sha256Hex(message.ticket);
    const ticket = tickets.get(hash);
    tickets.delete(hash); // single use, whatever happens next
    if (!ticket || ticket.expiresAt <= now() || !state.users[ticket.userId]) {
      conn.socket.close(4003, 'unauthorized');
      return;
    }
    clearTimeout(conn.authTimer);
    conn.authTimer = null;
    conn.userId = ticket.userId;
    const previous = connections.get(conn.userId);
    connections.set(conn.userId, conn);
    const user = state.users[conn.userId];
    send(conn, {
      type: 'ready',
      me: { id: user.id, nickname: user.nickname },
      contacts: contactsOf(user),
    });
    if (previous && previous !== conn) {
      // Newest connection wins. The old close handler sees it is no longer
      // current, so presence and any live call carry over untouched.
      previous.socket.close(4001, 'replaced');
    } else {
      notifyPresence(conn.userId, true);
    }
  }

  function onConnection(socket, req) {
    const ip = clientIp(req);
    const conn = {
      socket,
      ip,
      userId: null,
      lastSeen: now(),
      authTimer: null,
      closed: false,
      allowMessage: createRateLimiter(messageRateLimit),
    };
    allConnections.add(conn);
    conn.authTimer = setTimeout(() => {
      if (!conn.userId) socket.close(4002, 'auth timeout');
    }, authTimeoutMs);
    if (conn.authTimer.unref) conn.authTimer.unref();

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
        if (!conn.userId) socket.close(4003, 'unauthorized');
        return; // authenticated garbage is ignored, not fatal
      }
      try {
        if (!conn.userId) authenticateSocket(conn, message);
        else if (message.type !== 'auth') handleMessage(conn, message);
      } catch (err) {
        console.error('[contacts] message error:', err && err.message);
      }
    });
    socket.once('close', () => {
      if (conn.closed) return;
      conn.closed = true;
      if (conn.authTimer) clearTimeout(conn.authTimer);
      allConnections.delete(conn);
      if (!conn.userId || connections.get(conn.userId) !== conn) return;
      connections.delete(conn.userId);
      const call = calls.get(callByUser.get(conn.userId));
      if (call) {
        const other = call.callerId === conn.userId ? call.calleeId : call.callerId;
        const wasRinging = call.status === 'ringing';
        const wasCaller = call.callerId === conn.userId;
        removeCall(call);
        // Ringing: tell the other side at once. Active: free the busy
        // state only -- the peer-to-peer media may still be running, so
        // the server must not force a hang-up.
        if (wasRinging) {
          sendTo(other, { type: wasCaller ? 'call_cancelled' : 'call_ended', callId: call.id });
        }
      }
      notifyPresence(conn.userId, false);
    });
  }

  wss.on('connection', onConnection);

  let upgradeServer = null;
  function onUpgrade(req, socket, head) {
    if (pathnameOf(req) !== CONTACTS_WS_PATH) return; // not ours: leave it alone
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
    if (upgradeServer) throw new Error('contacts websocket already attached');
    upgradeServer = server;
    server.on('upgrade', onUpgrade);
  }

  const heartbeat = setInterval(() => {
    const at = now();
    for (const conn of [...allConnections]) {
      if (at - conn.lastSeen > heartbeatTimeoutMs) {
        try { conn.socket.terminate(); } catch { /* already gone */ }
      }
    }
    for (const [hash, ticket] of tickets) {
      if (ticket.expiresAt <= at) tickets.delete(hash);
    }
    try {
      if (pruneExpiredInvites()) save();
    } catch (err) {
      console.error('[contacts] cleanup error:', err && err.message);
    }
  }, heartbeatIntervalMs);
  if (heartbeat.unref) heartbeat.unref();

  let closed = false;
  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(heartbeat);
    for (const call of [...calls.values()]) removeCall(call);
    if (upgradeServer) {
      upgradeServer.removeListener('upgrade', onUpgrade);
      upgradeServer = null;
    }
    for (const conn of [...allConnections]) {
      if (conn.authTimer) clearTimeout(conn.authTimer);
      try { conn.socket.terminate(); } catch { /* already gone */ }
    }
    tickets.clear();
    return new Promise((resolve) => wss.close(() => resolve()));
  }

  return { middleware, attach, close, cleanup: close, dataFile, wsPath: CONTACTS_WS_PATH };
}

module.exports = { createContactsService, CONTACTS_WS_PATH, validateNickname };
