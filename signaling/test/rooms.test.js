'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { createRoomsService, ROOMS_WS_PATH } = require('../rooms');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Unref'd, so losing a race against it does not hold the test process open.
const timeout = (ms, message) => new Promise((_resolve, reject) => {
  setTimeout(() => reject(new Error(message)), ms).unref();
});
const peerId = () => crypto.randomBytes(16).toString('hex');
const CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;

function wrapSocket(socket) {
  const client = {
    socket,
    messages: [],
    waiters: [],
    closed: new Promise((resolve) => socket.once('close', (code) => resolve(code))),
    send(message) {
      socket.send(typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message));
    },
    waitFor(type, predicate = () => true, timeoutMs = 3000) {
      const index = client.messages.findIndex((m) => m.type === type && predicate(m));
      if (index >= 0) return Promise.resolve(client.messages.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, predicate, resolve };
        client.waiters.push(waiter);
        setTimeout(() => {
          const at = client.waiters.indexOf(waiter);
          if (at >= 0) {
            client.waiters.splice(at, 1);
            // Types only: a failure message must not print codes or tokens.
            reject(new Error(`timed out waiting for ${type}; buffered: ${client.messages.map((m) => m.type).join(',')}`));
          }
        }, timeoutMs).unref();
      });
    },
    async expectNone(type, ms = 70) {
      await delay(ms);
      assert.ok(!client.messages.some((m) => m.type === type), `unexpected ${type}`);
    },
  };
  socket.on('message', (data) => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { return; }
    const index = client.waiters.findIndex((w) => w.type === message.type && w.predicate(message));
    if (index >= 0) client.waiters.splice(index, 1)[0].resolve(message);
    else client.messages.push(message);
  });
  socket.on('error', () => {});
  return client;
}

async function start(t, options = {}) {
  const { rateLimits = {}, ...rest } = options;
  const service = createRoomsService({
    maxConnectionsPerIp: 100,
    messageRateLimit: { max: 10000 },
    rateLimits: {
      create: { max: 10000 },
      join: { max: 10000 },
      reconnect: { max: 10000 },
      ...rateLimits,
    },
    ...rest,
  });
  const server = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
  service.attach(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${server.address().port}${ROOMS_WS_PATH}`;
  const clients = [];

  const ctx = {
    async connect(socketOptions) {
      const socket = new WebSocket(url, socketOptions);
      const client = wrapSocket(socket);
      clients.push(client);
      await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      return client;
    },
    connectError(socketOptions) {
      const socket = new WebSocket(url, socketOptions);
      return new Promise((resolve, reject) => {
        socket.once('open', () => reject(new Error('connection was not rejected')));
        socket.once('error', (err) => resolve(err.message));
      });
    },
  };
  t.after(async () => {
    for (const client of clients) {
      try { client.socket.terminate(); } catch { /* gone */ }
    }
    await service.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return ctx;
}

async function createRoom(ctx, nickname = '房主') {
  const client = await ctx.connect();
  client.peerId = peerId();
  client.send({ type: 'room_create', nickname, peerId: client.peerId });
  client.joined = await client.waitFor('room_joined');
  return client;
}

// host may be omitted when the host is disconnected and cannot be told.
async function apply(ctx, code, nickname, host) {
  const client = await ctx.connect();
  client.peerId = peerId();
  client.nickname = nickname;
  client.send({ type: 'room_join', code, nickname, peerId: client.peerId });
  assert.deepEqual(await client.waitFor('room_waiting'), { type: 'room_waiting', code });
  if (host) {
    const { requests } = await host.waitFor('room_requests');
    client.requestId = requests.find((r) => r.nickname === nickname).id;
    client.requestsSeen = requests;
  }
  return client;
}

async function approve(host, applicant, existing) {
  host.send({ type: 'room_approve', requestId: applicant.requestId });
  applicant.joined = await applicant.waitFor('room_joined');
  applicant.roster = await applicant.waitFor('room_roster');
  for (const client of existing) client.roster = await client.waitFor('room_roster');
  applicant.hostRequests = (await host.waitFor('room_requests')).requests;
  return applicant;
}

async function addMember(ctx, host, code, nickname, existing) {
  return approve(host, await apply(ctx, code, nickname, host), existing);
}

test('creates a room with a unique readable code and answers ping', async (t) => {
  const ctx = await start(t);
  const client = await ctx.connect();
  client.send({ type: 'ping' });
  assert.deepEqual(await client.waitFor('pong'), { type: 'pong' });

  const id = peerId();
  client.send({ type: 'room_create', nickname: '  阿声  ', peerId: id });
  const joined = await client.waitFor('room_joined');
  assert.deepEqual(Object.keys(joined).sort(), [
    'code', 'dialMemberIds', 'hostId', 'maxMembers', 'memberId', 'members', 'reconnectToken', 'type',
  ]);
  assert.match(joined.code, CODE_PATTERN);
  assert.equal(joined.maxMembers, 4);
  assert.deepEqual(joined.dialMemberIds, []);
  assert.equal(joined.hostId, joined.memberId);
  assert.equal(typeof joined.reconnectToken, 'string');
  assert.equal(joined.reconnectToken.length, 43);
  assert.deepEqual(joined.members, [
    { id: joined.memberId, nickname: '阿声', peerId: id, connected: true },
  ]);

  // One websocket, one room.
  client.send({ type: 'room_create', nickname: '再来', peerId: peerId() });
  assert.equal((await client.waitFor('room_error')).code, 'invalid_request');
  client.send({ type: 'room_join', code: joined.code, nickname: '再来', peerId: peerId() });
  assert.equal((await client.waitFor('room_error')).code, 'invalid_request');

  const other = await createRoom(ctx, '另一间');
  assert.notEqual(other.joined.code, joined.code);
});

test('applicants wait outside the roster until the host approves', async (t) => {
  const ctx = await start(t);
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const second = await addMember(ctx, host, code, '小二', [host]);
  assert.deepEqual(second.joined.dialMemberIds, [host.joined.memberId]);

  const applicant = await apply(ctx, code, '小三', host);
  // The host learns a nickname and a request id, never the peer id.
  assert.deepEqual(applicant.requestsSeen, [{ id: applicant.requestId, nickname: '小三' }]);
  await applicant.expectNone('room_roster', 30);
  await second.expectNone('room_requests', 30);

  // A roster broadcast while the request is pending still excludes it.
  second.send({ type: 'room_leave' });
  const roster = await host.waitFor('room_roster');
  assert.deepEqual(roster.members.map((m) => m.nickname), ['房主']);
  assert.deepEqual((await host.waitFor('room_requests')).requests,
    [{ id: applicant.requestId, nickname: '小三' }]);
  await applicant.expectNone('room_roster', 30);

  await approve(host, applicant, [host]);
  assert.equal(applicant.joined.code, code);
  assert.equal(applicant.joined.hostId, host.joined.memberId);
  assert.deepEqual(applicant.joined.dialMemberIds, [host.joined.memberId]);
  assert.deepEqual(applicant.roster.members.map((m) => m.nickname), ['房主', '小三']);
  assert.deepEqual(host.roster, applicant.roster);
  assert.deepEqual(applicant.hostRequests, []);

  // The next newcomer dials everyone who was already there, in order.
  const fourth = await addMember(ctx, host, code, '小四', [host, applicant]);
  assert.deepEqual(fourth.joined.dialMemberIds,
    [host.joined.memberId, applicant.joined.memberId]);
  assert.deepEqual(fourth.joined.members.map((m) => m.nickname), ['房主', '小三', '小四']);
  assert.equal(fourth.joined.members[2].peerId, fourth.peerId);
});

test('only the host decides; rejection, applicant leave and applicant drop clear the request', async (t) => {
  const ctx = await start(t);
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const member = await addMember(ctx, host, code, '成员', [host]);

  const applicant = await apply(ctx, code, '申请人', host);
  member.send({ type: 'room_approve', requestId: applicant.requestId });
  member.send({ type: 'room_reject', requestId: applicant.requestId });
  host.send({ type: 'room_approve', requestId: 'no-such-request' });
  await applicant.expectNone('room_joined');
  assert.deepEqual(applicant.messages, []);

  host.send({ type: 'room_reject', requestId: applicant.requestId });
  const rejected = await applicant.waitFor('room_rejected');
  assert.equal(typeof rejected.message, 'string');
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);

  // A rejected socket is idle, so it can ask again -- and withdraw.
  applicant.send({ type: 'room_join', code, nickname: '申请人', peerId: applicant.peerId });
  await applicant.waitFor('room_waiting');
  assert.equal((await host.waitFor('room_requests')).requests.length, 1);
  applicant.send({ type: 'room_leave' });
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);

  const dropped = await apply(ctx, code, '掉线', host);
  dropped.socket.terminate();
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);
  await host.expectNone('room_roster', 30);
});

test('four members fill the room, at join time and at approval time', async (t) => {
  const ctx = await start(t);
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const second = await addMember(ctx, host, code, '小二', [host]);
  const third = await addMember(ctx, host, code, '小三', [host, second]);

  // Two applicants for the last seat.
  const fourth = await apply(ctx, code, '小四', host);
  const fifth = await apply(ctx, code, '小五', host);
  assert.equal(fifth.requestsSeen.length, 2);
  await approve(host, fourth, [host, second, third]);
  assert.deepEqual(fourth.joined.dialMemberIds,
    [host.joined.memberId, second.joined.memberId, third.joined.memberId]);
  assert.equal(fourth.roster.members.length, 4);
  assert.deepEqual(fourth.hostRequests, [{ id: fifth.requestId, nickname: '小五' }]);

  host.send({ type: 'room_approve', requestId: fifth.requestId });
  assert.equal((await fifth.waitFor('room_error')).code, 'room_full');
  // The host is told too, rather than the applicant just vanishing;
  // the frontend shows it without leaving the room.
  assert.equal((await host.waitFor('room_error')).code, 'room_full');
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);

  const late = await ctx.connect();
  late.send({ type: 'room_join', code, nickname: '迟到', peerId: peerId() });
  const error = await late.waitFor('room_error');
  assert.equal(error.code, 'room_full');
  assert.equal(typeof error.message, 'string');

  // A seat freed by leaving can be applied for again.
  third.send({ type: 'room_leave' });
  await host.waitFor('room_roster');
  await host.waitFor('room_requests');
  late.send({ type: 'room_join', code: code.toLowerCase(), nickname: '迟到', peerId: peerId() });
  assert.deepEqual(await late.waitFor('room_waiting'), { type: 'room_waiting', code });
});

test('host succession on leave hands pending requests to the earliest member', async (t) => {
  const ctx = await start(t);
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const second = await addMember(ctx, host, code, '小二', [host]);
  const third = await addMember(ctx, host, code, '小三', [host, second]);
  const applicant = await apply(ctx, code, '小四', host);

  host.send({ type: 'room_leave' });
  const roster = await second.waitFor('room_roster');
  assert.equal(roster.hostId, second.joined.memberId);
  assert.deepEqual(roster.members.map((m) => m.nickname), ['小二', '小三']);
  assert.deepEqual(await third.waitFor('room_roster'), roster);
  assert.deepEqual((await second.waitFor('room_requests')).requests,
    [{ id: applicant.requestId, nickname: '小四' }]);

  // The old host's socket is open and idle, and hears nothing more.
  await delay(70);
  assert.deepEqual(host.messages, []);
  host.send({ type: 'ping' });
  await host.waitFor('pong');

  await approve(second, applicant, [second, third]);
  assert.equal(applicant.joined.hostId, second.joined.memberId);
  assert.deepEqual(applicant.joined.dialMemberIds,
    [second.joined.memberId, third.joined.memberId]);
});

test('a pending request times out and the host list is updated', async (t) => {
  const ctx = await start(t, { requestTimeoutMs: 150 });
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const applicant = await apply(ctx, code, '久等', host);

  assert.equal((await applicant.waitFor('room_error')).code, 'request_timeout');
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);

  // Idle again, not stuck: the same socket can ask once more.
  applicant.send({ type: 'room_join', code, nickname: '久等', peerId: applicant.peerId });
  await applicant.waitFor('room_waiting');
  assert.equal((await host.waitFor('room_requests')).requests.length, 1);
  applicant.send({ type: 'room_leave' });
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);
});

test('validates nicknames, peer ids and codes, and survives malformed frames', async (t) => {
  const ctx = await start(t);
  const client = await ctx.connect();
  const bad = [
    'not json{',
    '[]',
    '"just a string"',
    Buffer.from('{"type":"ping"}'),
    { type: 'no_such_message' },
    { type: 'room_create', nickname: '阿声', peerId: 'A'.repeat(32) },
    { type: 'room_create', nickname: '阿声', peerId: 'abcd' },
    { type: 'room_create', nickname: '阿声' },
    { type: 'room_create', nickname: '   ', peerId: peerId() },
    { type: 'room_create', nickname: '声'.repeat(25), peerId: peerId() },
    { type: 'room_create', nickname: `阿${String.fromCharCode(0x202e)}声`, peerId: peerId() },
    { type: 'room_create', nickname: `阿${String.fromCharCode(0x07)}声`, peerId: peerId() },
    { type: 'room_create', nickname: String.fromCharCode(0xd800), peerId: peerId() },
    { type: 'room_create', nickname: 42, peerId: peerId() },
    { type: 'room_join', code: 'ABC', nickname: '阿声', peerId: peerId() },
    { type: 'room_join', code: 'ABCDE0', nickname: '阿声', peerId: peerId() },
    { type: 'room_join', code: 'ABCDEI', nickname: '阿声', peerId: peerId() },
  ];
  for (const message of bad) {
    client.send(message);
    assert.equal((await client.waitFor('room_error')).code, 'invalid_request');
  }

  client.send({ type: 'room_join', code: 'ZZZZZZ', nickname: '阿声', peerId: peerId() });
  assert.equal((await client.waitFor('room_error')).code, 'room_not_found');

  // Still alive, and a 24-character nickname is inside the limit.
  client.send({ type: 'ping' });
  await client.waitFor('pong');
  client.send({ type: 'room_create', nickname: '声'.repeat(24), peerId: peerId() });
  assert.equal((await client.waitFor('room_joined')).members[0].nickname, '声'.repeat(24));

  // Frames over 8 KB close the socket instead of being buffered.
  const big = await ctx.connect();
  big.send('x'.repeat(9 * 1024));
  assert.equal(await big.closed, 1009);
});

test('global room and pending caps are enforced', async (t) => {
  const ctx = await start(t, { maxRooms: 1, maxPendingPerRoom: 2 });
  const host = await createRoom(ctx);
  const { code } = host.joined;

  const other = await ctx.connect();
  other.send({ type: 'room_create', nickname: '另一间', peerId: peerId() });
  assert.equal((await other.waitFor('room_error')).code, 'server_full');

  await apply(ctx, code, '一', host);
  await apply(ctx, code, '二', host);
  other.send({ type: 'room_join', code, nickname: '三', peerId: peerId() });
  assert.equal((await other.waitFor('room_error')).code, 'too_many_requests');
});

test('create and join are rate limited per IP, and messages per connection', async (t) => {
  const ctx = await start(t, {
    rateLimits: {
      create: { windowMs: 60 * 1000, max: 2 },
      join: { windowMs: 60 * 1000, max: 2 },
    },
  });
  const first = await createRoom(ctx, '一');
  const second = await createRoom(ctx, '二');
  const third = await ctx.connect();
  third.send({ type: 'room_create', nickname: '三', peerId: peerId() });
  assert.equal((await third.waitFor('room_error')).code, 'rate_limited');

  // Probing for live codes is what the join limit measures.
  const missing = ['ZZZZZZ', 'YYYYYY', 'XXXXXX']
    .find((code) => code !== first.joined.code && code !== second.joined.code);
  for (let i = 0; i < 2; i += 1) {
    third.send({ type: 'room_join', code: missing, nickname: '三', peerId: peerId() });
    assert.equal((await third.waitFor('room_error')).code, 'room_not_found');
  }
  third.send({ type: 'room_join', code: missing, nickname: '三', peerId: peerId() });
  assert.equal((await third.waitFor('room_error')).code, 'rate_limited');
});

test('a connection flooding messages is closed', async (t) => {
  const ctx = await start(t, { messageRateLimit: { windowMs: 60 * 1000, max: 3 } });
  const client = await ctx.connect();
  for (let i = 0; i < 4; i += 1) client.send({ type: 'ping' });
  assert.equal(await client.closed, 1008);
});

test('disconnect grace, reconnect token rotation and replacing a live socket', async (t) => {
  const ctx = await start(t, { disconnectGraceMs: 30 * 1000 });
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const member = await addMember(ctx, host, code, '成员', [host]);
  const { memberId, reconnectToken } = member.joined;

  member.socket.terminate();
  const away = await host.waitFor('room_roster');
  assert.equal(away.hostId, host.joined.memberId);
  assert.deepEqual(away.members.map((m) => m.connected), [true, false]);

  const back = await ctx.connect();
  back.send({
    type: 'room_reconnect', code, memberId, reconnectToken: 'x'.repeat(43), peerId: peerId(),
  });
  assert.equal((await back.waitFor('room_error')).code, 'reconnect_failed');
  back.send({
    type: 'room_reconnect', code, memberId: 'no-such-member', reconnectToken, peerId: peerId(),
  });
  assert.equal((await back.waitFor('room_error')).code, 'reconnect_failed');

  const newPeerId = peerId();
  back.send({ type: 'room_reconnect', code, memberId, reconnectToken, peerId: newPeerId });
  const rejoined = await back.waitFor('room_joined');
  assert.equal(rejoined.memberId, memberId);
  assert.equal(rejoined.code, code);
  assert.notEqual(rejoined.reconnectToken, reconnectToken);
  assert.deepEqual(rejoined.dialMemberIds, [host.joined.memberId]);
  assert.deepEqual(rejoined.members.map((m) => m.connected), [true, true]);
  assert.equal(rejoined.members[1].peerId, newPeerId);
  assert.deepEqual((await host.waitFor('room_roster')).members, rejoined.members);
  await back.waitFor('room_roster');

  // The spent token is worthless, and the current one evicts the live
  // socket instead of letting one member be held twice.
  const again = await ctx.connect();
  again.send({ type: 'room_reconnect', code, memberId, reconnectToken, peerId: peerId() });
  assert.equal((await again.waitFor('room_error')).code, 'reconnect_failed');
  const thirdPeerId = peerId();
  again.send({
    type: 'room_reconnect',
    code,
    memberId,
    reconnectToken: rejoined.reconnectToken,
    peerId: thirdPeerId,
  });
  const third = await again.waitFor('room_joined');
  assert.notEqual(third.reconnectToken, rejoined.reconnectToken);
  assert.equal(third.members[1].peerId, thirdPeerId);
  assert.equal(await back.closed, 4001);
  const roster = await host.waitFor('room_roster');
  assert.deepEqual(roster.members.map((m) => m.connected), [true, true]);
  await again.waitFor('room_roster');
  // The evicted socket's close must not start a grace window.
  await host.expectNone('room_roster');
});

test('a returning host is told about requests that arrived while away', async (t) => {
  const ctx = await start(t, { disconnectGraceMs: 30 * 1000 });
  const host = await createRoom(ctx);
  const { code, memberId, reconnectToken } = host.joined;
  const member = await addMember(ctx, host, code, '成员', [host]);

  host.socket.terminate();
  assert.deepEqual((await member.waitFor('room_roster')).members.map((m) => m.connected),
    [false, true]);
  await apply(ctx, code, '等待', null);

  const back = await ctx.connect();
  back.send({ type: 'room_reconnect', code, memberId, reconnectToken, peerId: peerId() });
  const rejoined = await back.waitFor('room_joined');
  assert.equal(rejoined.hostId, memberId);
  assert.deepEqual(rejoined.dialMemberIds, [member.joined.memberId]);
  await back.waitFor('room_roster');
  assert.deepEqual((await back.waitFor('room_requests')).requests.map((r) => r.nickname),
    ['等待']);
});

test('grace expiry removes the member, passes the host on, and an empty room is deleted', async (t) => {
  const ctx = await start(t, { disconnectGraceMs: 150, requestTimeoutMs: 30 * 1000 });
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const member = await addMember(ctx, host, code, '成员', [host]);
  const applicant = await apply(ctx, code, '等待', host);

  host.socket.terminate();
  assert.deepEqual((await member.waitFor('room_roster')).members.map((m) => m.connected),
    [false, true]);
  const roster = await member.waitFor('room_roster');
  assert.equal(roster.hostId, member.joined.memberId);
  assert.deepEqual(roster.members.map((m) => m.nickname), ['成员']);
  assert.deepEqual((await member.waitFor('room_requests')).requests,
    [{ id: applicant.requestId, nickname: '等待' }]);

  // The last member leaving deletes the room and releases the applicant.
  member.send({ type: 'room_leave' });
  assert.equal((await applicant.waitFor('room_error')).code, 'room_not_found');
  const late = await ctx.connect();
  late.send({ type: 'room_join', code, nickname: '迟到', peerId: peerId() });
  assert.equal((await late.waitFor('room_error')).code, 'room_not_found');
  late.send({
    type: 'room_reconnect',
    code,
    memberId: member.joined.memberId,
    reconnectToken: member.joined.reconnectToken,
    peerId: peerId(),
  });
  assert.equal((await late.waitFor('room_error')).code, 'reconnect_failed');
});

test('foreign origins are refused and concurrent connections per IP are capped', async (t) => {
  const ctx = await start(t, { maxConnectionsPerIp: 2 });
  assert.match(await ctx.connectError({ origin: 'https://evil.example' }), /403/);

  const local = await ctx.connect({ origin: 'http://localhost:9000' });
  local.send({ type: 'ping' });
  await local.waitFor('pong');
  await ctx.connect();
  assert.match(await ctx.connectError(), /429/);
});

test('a seat in its grace window is in dialMemberIds, and peer ids are unique per room', async (t) => {
  const ctx = await start(t, { disconnectGraceMs: 30 * 1000 });
  const host = await createRoom(ctx);
  const { code } = host.joined;
  const member = await addMember(ctx, host, code, '成员', [host]);
  member.socket.terminate();
  assert.deepEqual((await host.waitFor('room_roster')).members.map((m) => m.connected),
    [true, false]);

  // The newcomer is told about the dropped seat; the frontend skips
  // dialling it and the returning member dials everyone instead.
  const applicant = await addMember(ctx, host, code, '新人', [host]);
  assert.deepEqual(applicant.joined.dialMemberIds,
    [host.joined.memberId, member.joined.memberId]);
  assert.deepEqual(applicant.joined.members.map((m) => m.connected), [true, false, true]);

  // A peer id already in the room cannot be claimed by an applicant
  // or by a reconnecting member.
  const impostor = await ctx.connect();
  impostor.send({ type: 'room_join', code, nickname: '冒充', peerId: host.peerId });
  assert.equal((await impostor.waitFor('room_error')).code, 'invalid_request');
  impostor.send({
    type: 'room_reconnect',
    code,
    memberId: member.joined.memberId,
    reconnectToken: member.joined.reconnectToken,
    peerId: host.peerId,
  });
  assert.equal((await impostor.waitFor('room_error')).code, 'invalid_request');
});

test('the heartbeat reaps a half-open socket into its grace window', async (t) => {
  const ctx = await start(t, {
    heartbeatTimeoutMs: 400,
    heartbeatIntervalMs: 25,
    disconnectGraceMs: 30 * 1000,
  });
  const host = await createRoom(ctx);
  const member = await addMember(ctx, host, host.joined.code, '成员', [host]);
  // No close frame, no pong: a phone that switched networks. The
  // member keeps answering server pings, so only the host is reaped.
  host.socket._socket.pause();
  const roster = await member.waitFor('room_roster');
  assert.deepEqual(roster.members.map((m) => m.connected), [false, true]);
  assert.equal(roster.hostId, host.joined.memberId, 'grace first, succession only on expiry');
  host.socket._socket.resume();
});

test('server.js runs a four-person room end to end, logs no credentials and shuts down cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-rooms-server-'));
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
      // STUN only whatever the surrounding environment holds: the
      // /api/ice limit below must never mint a real TURN credential.
      TURN_KEY_ID: '',
      TURN_KEY_API_TOKEN: '',
      TURN_URLS: '',
      TURN_CONFIG_FILE: path.join(dir, 'no-turn.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (health.ok) break;
    } catch { /* not up yet */ }
    if (attempt === 99) throw new Error(`server did not start: ${output}`);
    await delay(50);
  }

  const base = `http://127.0.0.1:${port}`;
  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true });
  assert.equal((await fetch(`${base}/api/contacts/me`)).status, 401);

  // The rooms path must survive the unknown-upgrade handler in server.js,
  // which destroys every upgrade it does not recognise. Real defaults
  // here -- rate limits and per-IP caps included -- with every client
  // on one address, as four friends behind one NAT would be.
  const ctx = {
    async connect() {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${ROOMS_WS_PATH}`);
      const client = wrapSocket(socket);
      await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      return client;
    },
  };
  const nickname = '绝密昵称xyz';
  const host = await createRoom(ctx, nickname);
  const { code } = host.joined;
  assert.match(code, CODE_PATTERN);
  const second = await addMember(ctx, host, code, '小二', [host]);
  const third = await addMember(ctx, host, code, '小三', [host, second]);
  const fourth = await addMember(ctx, host, code, '小四', [host, second, third]);
  assert.equal(fourth.roster.members.length, 4);
  assert.deepEqual(fourth.joined.dialMemberIds,
    [host.joined.memberId, second.joined.memberId, third.joined.memberId]);

  const fifth = await ctx.connect();
  fifth.send({ type: 'room_join', code, nickname: '小五', peerId: peerId() });
  assert.equal((await fifth.waitFor('room_error')).code, 'room_full');

  fourth.send({ type: 'room_leave' });
  for (const client of [host, second, third]) {
    assert.equal((await client.waitFor('room_roster')).members.length, 3);
  }
  assert.deepEqual((await host.waitFor('room_requests')).requests, []);

  host.send({ type: 'room_leave' });
  const roster = await second.waitFor('room_roster');
  assert.equal(roster.hostId, second.joined.memberId);
  assert.deepEqual(roster.members.map((m) => m.nickname), ['小二', '小三']);
  assert.deepEqual(await third.waitFor('room_roster'), roster);
  assert.deepEqual((await second.waitFor('room_requests')).requests, []);

  // Cloudflare STUN only, and the per-IP ceiling is where server.js
  // says it is: 40 in five minutes, then 429.
  const ice = await (await fetch(`${base}/api/ice`)).json();
  assert.deepEqual(ice.iceServers, [{ urls: ['stun:stun.cloudflare.com:3478'] }]);
  for (let i = 1; i < 40; i += 1) {
    assert.equal((await fetch(`${base}/api/ice`)).status, 200);
  }
  assert.equal((await fetch(`${base}/api/ice`)).status, 429);

  const unknown = wrapSocket(new WebSocket(`ws://127.0.0.1:${port}/nope`));
  await Promise.race([
    unknown.closed,
    timeout(2000, 'unknown upgrade path left hanging'),
  ]);

  await delay(50);
  const secrets = [code, nickname, '小二', '小三', '小四'];
  for (const client of [host, second, third, fourth]) {
    secrets.push(client.joined.reconnectToken, client.joined.memberId, client.peerId);
  }
  for (const secret of secrets) {
    assert.ok(!output.includes(secret), 'server output leaked a room credential');
  }

  // Shutdown closes the rooms service too, even with a socket still open.
  child.kill('SIGTERM');
  const exitCode = await Promise.race([
    new Promise((r) => child.once('exit', (code) => r(code))),
    timeout(4000, 'server did not shut down'),
  ]);
  assert.equal(exitCode, 0);
});
