'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { createContactsService } = require('../contacts');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HIGH_LIMITS = Object.fromEntries(
  ['ip', 'register', 'preview', 'accept', 'user', 'invite', 'ticket']
    .map((name) => [name, { max: 10000 }]),
);

function wrapSocket(socket) {
  const client = {
    socket,
    messages: [],
    waiters: [],
    closed: new Promise((resolve) => socket.once('close', (code) => resolve(code))),
    send(message) {
      socket.send(typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message));
    },
    waitFor(type, timeoutMs = 3000) {
      const index = client.messages.findIndex((m) => m.type === type);
      if (index >= 0) return Promise.resolve(client.messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve };
        client.waiters.push(waiter);
        setTimeout(() => {
          const at = client.waiters.indexOf(waiter);
          if (at >= 0) {
            client.waiters.splice(at, 1);
            reject(new Error(`timed out waiting for ${type}; buffered: ${client.messages.map((m) => m.type).join(',')}`));
          }
        }, timeoutMs).unref();
      });
    },
    async expectNone(type, ms = 80) {
      await delay(ms);
      assert.ok(!client.messages.some((m) => m.type === type), `unexpected ${type}`);
    },
  };
  socket.on('message', (data) => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    const index = client.waiters.findIndex((w) => w.type === message.type);
    if (index >= 0) client.waiters.splice(index, 1)[0].resolve(message);
    else client.messages.push(message);
  });
  socket.on('error', () => {});
  return client;
}

async function start(t, options = {}) {
  const ownDir = options.dataFile ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'voice-contacts-'));
  const dataFile = options.dataFile || path.join(ownDir, 'data', 'contacts.json');
  const service = createContactsService({
    rateLimits: HIGH_LIMITS,
    messageRateLimit: { max: 10000 },
    heartbeatIntervalMs: 60 * 1000,
    ...options,
    dataFile,
  });
  const server = http.createServer((req, res) => service.middleware(req, res, () => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  }));
  service.attach(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  let closed = false;

  const ctx = {
    base,
    dataFile,
    service,
    async request(method, route, { user, body, headers = {}, raw } = {}) {
      const allHeaders = { ...headers };
      if (user) {
        allHeaders['X-Voice-Id'] = user.id;
        allHeaders.Authorization = `Bearer ${user.secret}`;
      }
      let payload;
      if (raw !== undefined) {
        payload = raw;
        allHeaders['Content-Type'] = allHeaders['Content-Type'] || 'application/json';
      } else if (body !== undefined) {
        payload = JSON.stringify(body);
        allHeaders['Content-Type'] = 'application/json';
      }
      const response = await fetch(`${base}${route}`, { method, headers: allHeaders, body: payload });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
    },
    async register(nickname) {
      const res = await ctx.request('POST', '/api/contacts/register', { body: { nickname } });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    },
    async invite(user) {
      const res = await ctx.request('POST', '/api/contacts/invites', { user, body: {} });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body;
    },
    async befriend(a, b) {
      const { token } = await ctx.invite(a);
      const res = await ctx.request('POST', '/api/contacts/invites/accept', { user: b, body: { token } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
    async ticket(user) {
      const res = await ctx.request('POST', '/api/contacts/ws-ticket', { user, body: {} });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.ticket;
    },
    async connectRaw(ticket) {
      const socket = new WebSocket(`${base.replace('http', 'ws')}/api/contacts/ws`);
      const client = wrapSocket(socket);
      clients.push(client);
      await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      if (ticket) client.send({ type: 'auth', ticket });
      return client;
    },
    async connect(user) {
      const client = await ctx.connectRaw(await ctx.ticket(user));
      client.ready = await client.waitFor('ready');
      return client;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const client of clients) {
        try { client.socket.terminate(); } catch { /* gone */ }
      }
      await service.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  t.after(async () => {
    await ctx.close();
    if (ownDir) fs.rmSync(ownDir, { recursive: true, force: true });
  });
  return ctx;
}

test('register, authenticate, validate nicknames and guard the API', async (t) => {
  const ctx = await start(t);
  const res = await ctx.request('POST', '/api/contacts/register', { body: { nickname: '  阿声  ' } });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.body.nickname, '阿声');
  assert.match(res.body.id, /^[A-Za-z0-9_-]{22}$/); // 128 bits
  assert.match(res.body.secret, /^[A-Za-z0-9_-]{43}$/); // 256 bits
  const user = res.body;

  const me = await ctx.request('GET', '/api/contacts/me', { user });
  assert.deepEqual(me.body, { id: user.id, nickname: '阿声', contacts: [] });

  // The secret itself is never on disk, and the file is private.
  assert.ok(!fs.readFileSync(ctx.dataFile, 'utf8').includes(user.secret));
  assert.equal(fs.statSync(ctx.dataFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(ctx.dataFile)).mode & 0o777, 0o700);

  assert.equal((await ctx.request('GET', '/api/contacts/me')).status, 401);
  assert.equal((await ctx.request('GET', '/api/contacts/me', {
    user: { id: user.id, secret: 'A'.repeat(43) },
  })).status, 401);
  assert.equal((await ctx.request('GET', '/api/contacts/me', {
    user, headers: { Origin: 'https://evil.example' },
  })).status, 403);

  for (const nickname of ['', '   ', '声'.repeat(25), 'a\u0007b', 'a\u202Eb', 42, null]) {
    const bad = await ctx.request('POST', '/api/contacts/register', { body: { nickname } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_nickname');
  }
  assert.equal((await ctx.register('声'.repeat(24))).nickname.length, 24);
  assert.equal((await ctx.request('POST', '/api/contacts/register', {
    raw: JSON.stringify({ nickname: 'x', pad: 'y'.repeat(5000) }),
  })).status, 413);
  assert.equal((await ctx.request('POST', '/api/contacts/register', { raw: '{nope' })).status, 400);

  const preflight = await fetch(`${ctx.base}/api/contacts/me`, {
    method: 'OPTIONS',
    headers: { Origin: 'capacitor://localhost', 'Access-Control-Request-Method': 'GET' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'capacitor://localhost');

  const renamed = await ctx.request('PATCH', '/api/contacts/me', { user, body: { nickname: '新名字' } });
  assert.equal(renamed.body.nickname, '新名字');
});

test('invites preview without an id, are single-use, mutual and expire', async (t) => {
  let current = Date.now();
  const ctx = await start(t, { now: () => current });
  const a = await ctx.register('甲');
  const b = await ctx.register('乙');
  const c = await ctx.register('丙');

  const invite = await ctx.invite(a);
  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(invite.expiresAt) - current, 24 * 60 * 60 * 1000);
  assert.ok(!fs.readFileSync(ctx.dataFile, 'utf8').includes(invite.token));

  const preview = await ctx.request('POST', '/api/contacts/invites/preview', { body: { token: invite.token } });
  assert.equal(preview.status, 200);
  assert.deepEqual(Object.keys(preview.body).sort(), ['expiresAt', 'nickname']);
  assert.equal(preview.body.nickname, '甲');

  const accepted = await ctx.request('POST', '/api/contacts/invites/accept', {
    user: b, body: { token: invite.token },
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body.contact, { id: a.id, nickname: '甲', online: false });
  assert.deepEqual((await ctx.request('GET', '/api/contacts/me', { user: a })).body.contacts,
    [{ id: b.id, nickname: '乙', online: false }]);
  assert.deepEqual((await ctx.request('GET', '/api/contacts/me', { user: b })).body.contacts,
    [{ id: a.id, nickname: '甲', online: false }]);

  // Consumed: neither a second accept nor a preview works.
  assert.equal((await ctx.request('POST', '/api/contacts/invites/accept', {
    user: c, body: { token: invite.token },
  })).status, 404);
  assert.equal((await ctx.request('POST', '/api/contacts/invites/preview', {
    body: { token: invite.token },
  })).status, 404);

  // Own invite is refused without burning it.
  const own = await ctx.invite(a);
  assert.equal((await ctx.request('POST', '/api/contacts/invites/accept', {
    user: a, body: { token: own.token },
  })).body.error, 'self_invite');
  assert.equal((await ctx.request('POST', '/api/contacts/invites/preview', {
    body: { token: own.token },
  })).status, 200);

  current += 24 * 60 * 60 * 1000 + 1;
  const expired = await ctx.request('POST', '/api/contacts/invites/preview', { body: { token: own.token } });
  assert.equal(expired.status, 404);
  assert.equal(expired.body.error, 'invite_invalid');
  assert.equal((await ctx.request('POST', '/api/contacts/invites/preview', {
    body: { token: 'not-a-token' },
  })).status, 400);
});

test('presence is contacts-only and a call rings, is accepted and ends', async (t) => {
  const ctx = await start(t);
  const a = await ctx.register('甲');
  const b = await ctx.register('乙');
  const c = await ctx.register('陌生人');
  await ctx.befriend(a, b);

  const ca = await ctx.connect(a);
  assert.deepEqual(ca.ready.me, { id: a.id, nickname: '甲' });
  assert.deepEqual(ca.ready.contacts, [{ id: b.id, nickname: '乙', online: false }]);

  const cc = await ctx.connect(c);
  assert.deepEqual(cc.ready.contacts, []); // no way to see anyone's status
  cc.send({ type: 'call_request', to: a.id, peerId: 'peer-c' });
  assert.equal((await cc.waitFor('call_error')).code, 'not_contact');
  await ca.expectNone('incoming_call');

  const cb = await ctx.connect(b);
  assert.deepEqual(cb.ready.contacts, [{ id: a.id, nickname: '甲', online: true }]);
  assert.deepEqual(await ca.waitFor('presence'), { type: 'presence', id: b.id, online: true });

  await ctx.request('PATCH', '/api/contacts/me', { user: b, body: { nickname: '乙改名' } });
  assert.deepEqual((await ca.waitFor('contacts')).contacts,
    [{ id: b.id, nickname: '乙改名', online: true }]);

  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a-1' });
  const ringing = await ca.waitFor('call_ringing');
  assert.equal(ringing.to, b.id);
  const incoming = await cb.waitFor('incoming_call');
  assert.deepEqual(incoming, {
    type: 'incoming_call',
    callId: ringing.callId,
    from: { id: a.id, nickname: '甲' },
    peerId: 'peer-a-1',
  });

  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a-2' }); // duplicate
  assert.equal((await ca.waitFor('call_error')).code, 'busy');
  ca.send({ type: 'call_accept', callId: ringing.callId, peerId: 'peer-a-2' }); // caller cannot accept
  assert.equal((await ca.waitFor('call_error')).code, 'invalid_call_state');
  cc.send({ type: 'call_end', callId: ringing.callId }); // non-participant: no effect

  cb.send({ type: 'call_accept', callId: ringing.callId, peerId: 'peer-b-1' });
  assert.deepEqual(await ca.waitFor('call_accepted'),
    { type: 'call_accepted', callId: ringing.callId, peerId: 'peer-b-1' });
  cb.send({ type: 'call_end', callId: ringing.callId });
  assert.deepEqual(await ca.waitFor('call_ended'), { type: 'call_ended', callId: ringing.callId });

  cb.socket.close();
  assert.deepEqual(await ca.waitFor('presence'), { type: 'presence', id: b.id, online: false });
  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a-3' });
  assert.equal((await ca.waitFor('call_error')).code, 'offline');
});

test('reject, cancel, ring timeout, busy third party and malformed messages', async (t) => {
  const ctx = await start(t, { ringTimeoutMs: 400 });
  const a = await ctx.register('甲');
  const b = await ctx.register('乙');
  const d = await ctx.register('丁');
  await ctx.befriend(a, b);
  await ctx.befriend(a, d);
  const ca = await ctx.connect(a);
  const cb = await ctx.connect(b);
  const cd = await ctx.connect(d);

  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  let { callId } = await ca.waitFor('call_ringing');
  await cb.waitFor('incoming_call');
  cd.send({ type: 'call_request', to: a.id, peerId: 'peer-d' });
  assert.equal((await cd.waitFor('call_error')).code, 'busy');
  cb.send({ type: 'call_reject', callId });
  assert.deepEqual(await ca.waitFor('call_rejected'), { type: 'call_rejected', callId });

  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  ({ callId } = await ca.waitFor('call_ringing'));
  await cb.waitFor('incoming_call');
  ca.send({ type: 'call_cancel', callId });
  assert.deepEqual(await cb.waitFor('call_cancelled'), { type: 'call_cancelled', callId });

  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  ({ callId } = await ca.waitFor('call_ringing'));
  await cb.waitFor('incoming_call');
  assert.deepEqual(await ca.waitFor('call_timeout'), { type: 'call_timeout', callId });
  assert.deepEqual(await cb.waitFor('call_timeout'), { type: 'call_timeout', callId });

  // Garbage of every shape: ignored or a clean error, never a crash.
  ca.send('this is not json');
  ca.send(Buffer.from([0, 1, 2, 3]));
  ca.send({ type: 'nonsense' });
  ca.send({ type: 'call_request', to: 123, peerId: null });
  assert.equal((await ca.waitFor('call_error')).code, 'invalid_request');
  ca.send({ type: 'call_request', to: b.id, peerId: 'bad peer/id' });
  assert.equal((await ca.waitFor('call_error')).code, 'invalid_request');
  ca.send({ type: 'ping' });
  assert.deepEqual(await ca.waitFor('pong'), { type: 'pong' });
});

test('disconnect handling and mutual deletion', async (t) => {
  const ctx = await start(t);
  const a = await ctx.register('甲');
  const b = await ctx.register('乙');
  await ctx.befriend(a, b);
  const ca = await ctx.connect(a);
  let cb = await ctx.connect(b);
  await ca.waitFor('presence');

  // Callee drops while ringing: caller is told at once.
  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  const first = await ca.waitFor('call_ringing');
  await cb.waitFor('incoming_call');
  cb.socket.terminate();
  assert.deepEqual(await ca.waitFor('call_ended'), { type: 'call_ended', callId: first.callId });
  await ca.waitFor('presence');

  // Callee drops mid-call: busy state is freed, but no forced hang-up.
  cb = await ctx.connect(b);
  await ca.waitFor('presence');
  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  const second = await ca.waitFor('call_ringing');
  await cb.waitFor('incoming_call');
  cb.send({ type: 'call_accept', callId: second.callId, peerId: 'peer-b' });
  await ca.waitFor('call_accepted');
  cb.socket.terminate();
  await ca.waitFor('presence');
  await ca.expectNone('call_ended');
  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  assert.equal((await ca.waitFor('call_error')).code, 'offline'); // not busy

  cb = await ctx.connect(b);
  await ca.waitFor('presence');
  const removed = await ctx.request('DELETE', `/api/contacts/${b.id}`, { user: a });
  assert.equal(removed.status, 200);
  assert.deepEqual((await ca.waitFor('contacts')).contacts, []);
  assert.deepEqual((await cb.waitFor('contacts')).contacts, []);
  assert.deepEqual((await ctx.request('GET', '/api/contacts/me', { user: b })).body.contacts, []);
  assert.equal((await ctx.request('DELETE', `/api/contacts/${b.id}`, { user: a })).status, 404);
  ca.send({ type: 'call_request', to: b.id, peerId: 'peer-a' });
  assert.equal((await ca.waitFor('call_error')).code, 'not_contact');
});

test('tickets are single-use, newest connection wins, timeouts fire', async (t) => {
  const ctx = await start(t);
  const a = await ctx.register('甲');
  const first = await ctx.connect(a);
  const second = await ctx.connect(a);
  assert.equal(await first.closed, 4001);
  second.send({ type: 'ping' });
  await second.waitFor('pong');

  const ticket = await ctx.ticket(a);
  const third = await ctx.connectRaw(ticket);
  await third.waitFor('ready');
  const replay = await ctx.connectRaw(ticket);
  assert.equal(await replay.closed, 4003);

  const impatient = await start(t, { authTimeoutMs: 60 });
  const silent = await impatient.connectRaw(null);
  assert.equal(await silent.closed, 4002);

  const strict = await start(t, { heartbeatTimeoutMs: 120, heartbeatIntervalMs: 20 });
  const user = await strict.register('乙');
  const idle = await strict.connect(user);
  await idle.closed; // terminated for silence; exact code is a transport detail
});

test('state survives a restart and corruption fails loudly', async (t) => {
  const ctx = await start(t);
  const a = await ctx.register('甲');
  const b = await ctx.register('乙');
  await ctx.befriend(a, b);
  const outstanding = await ctx.invite(a);
  await ctx.close();

  const reopened = await start(t, { dataFile: ctx.dataFile });
  assert.deepEqual((await reopened.request('GET', '/api/contacts/me', { user: a })).body.contacts,
    [{ id: b.id, nickname: '乙', online: false }]);
  assert.equal((await reopened.request('POST', '/api/contacts/invites/preview', {
    body: { token: outstanding.token },
  })).status, 200);
  await reopened.close();

  fs.writeFileSync(ctx.dataFile, '{corrupt');
  assert.throws(() => createContactsService({ dataFile: ctx.dataFile }), /corrupt/);
  assert.equal(fs.readFileSync(ctx.dataFile, 'utf8'), '{corrupt'); // never silently cleared
});

test('server.js serves PeerJS signaling and contacts websockets side by side', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-server-'));
  const port = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      CONTACTS_DATA_FILE: path.join(dir, 'data', 'contacts.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise((r) => child.once('exit', r)), delay(3000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await fetch(`${base}/healthz`);
      if (health.ok) break;
    } catch { /* not up yet */ }
    if (attempt === 99) throw new Error(`server did not start: ${output}`);
    await delay(50);
  }
  assert.equal((await fetch(`${base}/`)).status, 200); // room-code page intact
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);

  const registered = await (await fetch(`${base}/api/contacts/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nickname: '甲' }),
  })).json();
  const { ticket } = await (await fetch(`${base}/api/contacts/ws-ticket`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Voice-Id': registered.id,
      Authorization: `Bearer ${registered.secret}`,
    },
    body: '{}',
  })).json();

  const contactsSocket = new WebSocket(`ws://127.0.0.1:${port}/api/contacts/ws`);
  const contacts = wrapSocket(contactsSocket);
  await new Promise((resolve, reject) => {
    contactsSocket.once('open', resolve);
    contactsSocket.once('error', reject);
  });
  contacts.send({ type: 'auth', ticket });
  assert.equal((await contacts.waitFor('ready')).me.nickname, '甲');

  // The old direct-attach PeerJS server would have aborted the contacts
  // upgrade above; now both paths must work at once.
  const peerSocket = new WebSocket(
    `ws://127.0.0.1:${port}/peerjs/peerjs?id=integration-peer&token=integration-token&key=peerjs`,
  );
  const peer = wrapSocket(peerSocket);
  assert.equal((await peer.waitFor('OPEN')).type, 'OPEN');

  const unknown = new WebSocket(`ws://127.0.0.1:${port}/nope`);
  const unknownClient = wrapSocket(unknown);
  await Promise.race([
    unknownClient.closed,
    delay(2000).then(() => { throw new Error('unknown upgrade path left hanging'); }),
  ]);

  contactsSocket.close();
  peerSocket.close();
  assert.ok(!output.includes(registered.secret));
  assert.ok(!output.includes(ticket));
});
