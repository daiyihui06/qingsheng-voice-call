'use strict';

// Group-room frontend state machine, run for real: web/app.js in a VM
// with a DOM stub built from the ids in web/index.html, fake timers,
// a mock PeerJS and a mock room WebSocket. What this cannot cover is
// real WebRTC (ICE, TURN, audio playback, autoplay policy), real
// browser layout, and the server side of the protocol; those need
// devices. Everything the client decides on its own is exercised.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
const IDS = [...INDEX.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.style = {};
    this.handlers = {};
    this.attributes = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.srcObject = null;
    this.queries = {};
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => { if (force) classes.add(c); else classes.delete(c); },
      contains: (c) => classes.has(c),
    };
  }
  append(...kids) { kids.forEach((k) => this.appendChild(k)); }
  appendChild(kid) { kid.parent = this; this.children.push(kid); return kid; }
  replaceChildren(...kids) { this.children = []; this.append(...kids); }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  dispatch(type, event = {}) { (this.handlers[type] || []).forEach((fn) => fn(event)); }
  click() { this.dispatch('click', {}); }
  focus() { this.focused = true; }
  select() {}
  scrollIntoView() {}
  play() { this.played = true; return Promise.resolve(); }
  querySelector(sel) { return (this.queries[sel] ||= new El(sel === 'button' ? 'button' : 'span')); }
}

function textOf(el) {
  return el.textContent + el.children.map(textOf).join('');
}
function findAll(el, pred, out = []) {
  if (pred(el)) out.push(el);
  el.children.forEach((c) => findAll(c, pred, out));
  return out;
}
const buttons = (el) => findAll(el, (e) => e.tagName === 'BUTTON');

function makeHarness({ storage = {} } = {}) {
  let now = 1000000;
  let timerSeq = 0;
  const timers = new Map();
  const addTimer = (fn, ms, interval) => {
    timerSeq += 1;
    timers.set(timerSeq, { at: now + (ms || 0), fn, interval: interval ? ms : 0 });
    return timerSeq;
  };
  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!next || t.at < next.t.at)) next = { id, t };
      }
      if (!next) break;
      now = next.t.at;
      if (next.t.interval) next.t.at += next.t.interval;
      else timers.delete(next.id);
      next.t.fn();
    }
    now = target;
  }

  const peers = [];
  const sockets = [];
  const fetches = [];
  let micCalls = 0;
  let lastTrack = null;

  class MockPc {
    constructor() { this.iceConnectionState = 'new'; this.handlers = {}; }
    addEventListener(t, fn) { (this.handlers[t] ||= []).push(fn); }
    setIce(s) {
      this.iceConnectionState = s;
      (this.handlers.iceconnectionstatechange || []).forEach((fn) => fn());
    }
    restartIce() { this.restarts = (this.restarts || 0) + 1; }
  }
  class MockCall {
    constructor(peer) {
      this.peer = peer;
      this.handlers = {};
      this.peerConnection = new MockPc();
      this.closed = false;
      this.answeredWith = null;
    }
    on(t, fn) { (this.handlers[t] ||= []).push(fn); }
    emit(t, arg) { (this.handlers[t] || []).slice().forEach((fn) => fn(arg)); }
    answer(stream) { this.answeredWith = stream; }
    close() { if (this.closed) return; this.closed = true; this.emit('close'); }
    connect() { // stream plus ICE, as a working connection delivers
      this.peerConnection.setIce('connected');
      this.emit('stream', { id: `remote-${this.peer}` });
    }
  }
  class MockPeer {
    constructor(id, options) {
      this.id = id;
      this.options = options;
      this.handlers = {};
      this.destroyed = false;
      this.disconnected = false;
      this.calls = [];
      this.reconnects = 0;
      peers.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    on(t, fn) { (this.handlers[t] ||= []).push(fn); }
    once(t, fn) {
      const wrap = (a) => { this.handlers[t] = this.handlers[t].filter((f) => f !== wrap); fn(a); };
      this.on(t, wrap);
    }
    emit(t, arg) { (this.handlers[t] || []).slice().forEach((fn) => fn(arg)); }
    call(peerId, stream) {
      const c = new MockCall(peerId);
      c.localStream = stream;
      this.calls.push(c);
      return c;
    }
    destroy() { this.destroyed = true; }
    reconnect() { this.disconnected = false; this.reconnects += 1; }
  }
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.handlers = {};
      sockets.push(this);
    }
    addEventListener(t, fn) { (this.handlers[t] ||= []).push(fn); }
    emit(t, arg) { (this.handlers[t] || []).slice().forEach((fn) => fn(arg)); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close', { code: 1000 }); }
    open() { this.readyState = 1; this.emit('open', {}); }
    message(obj) { this.emit('message', { data: JSON.stringify(obj) }); }
    serverClose() { this.readyState = 3; this.emit('close', { code: 1006 }); }
  }
  MockWebSocket.CONNECTING = 0;
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSING = 2;
  MockWebSocket.CLOSED = 3;

  const elements = new Map(IDS.map((id) => [id, new El('div')]));
  const store = new Map(Object.entries(storage));
  const sandbox = {
    console,
    crypto: globalThis.crypto,
    URLSearchParams,
    AbortController,
    queueMicrotask,
    setTimeout: (fn, ms) => addTimer(fn, ms, false),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => addTimer(fn, ms, true),
    clearInterval: (id) => timers.delete(id),
    Date: class extends Date { static now() { return now; } },
    Peer: MockPeer,
    WebSocket: MockWebSocket,
    MediaMetadata: class {},
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => new El(tag),
      body: new El('body'),
      visibilityState: 'visible',
      addEventListener: () => {},
      execCommand: () => true,
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          micCalls += 1;
          lastTrack = {
            enabled: true, stopped: false, handlers: {},
            addEventListener(t, fn) { this.handlers[t] = fn; },
            stop() { this.stopped = true; },
          };
          const track = lastTrack;
          return { getAudioTracks: () => [track], getTracks: () => [track] };
        },
      },
      clipboard: { writeText: async () => {} },
    },
    location: {
      protocol: 'https:', hostname: 'voice.example', host: 'voice.example',
      port: '', origin: 'https://voice.example', pathname: '/', search: '', hash: '',
    },
    history: { replaceState: () => {} },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    fetch: async (url) => {
      fetches.push(url);
      let data = {};
      if (url === '/api/ice') {
        data = { iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          { urls: 'turn:turn.example:3478', username: 'u', credential: 'c' },
        ] };
      } else if (url === '/api/contacts/me') data = { nickname: '阿强', contacts: [] };
      else if (url === '/api/contacts/ws-ticket') data = { ticket: 't' };
      return { ok: true, status: 200, json: async () => data };
    },
    addEventListener: () => {},
    isSecureContext: true,
    confirm: () => true,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${APP_JS}\n;globalThis.__app = { state, els, createRoom, joinRoom, hangup,
    toggleMute, startContactCall, handleCallAccepted, handleIncomingContactCall,
    roomConnectionCount };`, sandbox);

  return {
    app: sandbox.__app,
    peers, sockets, fetches, store, advance, MockCall,
    track: () => lastTrack,
    micCalls: () => micCalls,
    roomSockets: () => sockets.filter((s) => s.url.endsWith('/api/rooms/ws')),
    ws: () => sockets.filter((s) => s.url.endsWith('/api/rooms/ws')).at(-1),
    peer: () => peers.at(-1),
  };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
}

const P = { a: 'a'.repeat(32), b: 'b'.repeat(32), c: 'c'.repeat(32), d: 'd'.repeat(32) };
const member = (id, nickname, peerId, connected = true) => ({ id, nickname, peerId, connected });

// Join and land in a room; returns the socket. Members/dial ids are
// whatever the test says the server sent.
async function joinedRoom(h, { members, dialMemberIds = [], hostId = 'm1', memberId = 'm2', code = 'ABC234' }) {
  await h.app.joinRoom(code);
  const ws = h.ws();
  ws.open();
  ws.message({
    type: 'room_joined', code, memberId, reconnectToken: 'tok-1', hostId,
    members: members(h), maxMembers: 4, dialMemberIds,
  });
  return ws;
}
const twoMembers = (h) => [member('m1', '房主甲', P.a), member('m2', '我', h.app.state.room.peerId)];

test('room nickname: contacts nickname, then stored, then default; 1-24 chars', async () => {
  let h = makeHarness({ storage: { 'voice-room-nickname-v1': '小雨' } });
  assert.equal(h.app.els.roomNickname.value, '小雨');

  h = makeHarness({ storage: {
    'voice-room-nickname-v1': '小雨',
    'voice-contacts-identity-v1': JSON.stringify({ id: 'u1', secret: 's', nickname: '阿强' }),
  } });
  await flush();
  assert.equal(h.app.els.roomNickname.value, '阿强');

  h = makeHarness();
  assert.equal(h.app.els.roomNickname.value, '朋友');
  h.app.els.roomNickname.value = '   ';
  await h.app.createRoom();
  assert.match(h.app.els.homeError.textContent, /1–24/);
  assert.equal(h.app.state.mode, null);
  assert.equal(h.micCalls(), 0);
  h.app.els.roomNickname.value = '长'.repeat(25);
  await h.app.createRoom();
  assert.match(h.app.els.homeError.textContent, /1–24/);
  assert.equal(h.micCalls(), 0);
  h.app.els.roomNickname.value = '  小雨  ';
  await h.app.createRoom();
  assert.equal(h.store.get('voice-room-nickname-v1'), '小雨');
});

test('create: microphone, /api/ice, random Peer id with explicit ICE, then room_create', async () => {
  const h = makeHarness();
  await h.app.createRoom();
  assert.ok(h.fetches.includes('/api/ice'));
  assert.match(h.peer().id, /^[0-9a-f]{32}$/);
  assert.equal(h.peer().options.config.iceServers.length, 2);
  assert.ok(!JSON.stringify(h.peer().options).includes('google'));
  assert.equal(h.track().enabled, false, 'microphone stays off until joined');
  const ws = h.ws();
  assert.equal(ws.url, 'wss://voice.example/api/rooms/ws');
  ws.open();
  assert.deepEqual(ws.sent[0], { type: 'room_create', nickname: '朋友', peerId: h.peer().id });

  ws.message({
    type: 'room_joined', code: 'XYZ789', memberId: 'm1', reconnectToken: 'tok-1', hostId: 'm1',
    members: [member('m1', '朋友', h.peer().id)], maxMembers: 4, dialMemberIds: [],
  });
  assert.equal(h.track().enabled, true);
  assert.equal(h.app.els.roomCode.textContent, 'XYZ789');
  assert.equal(h.app.els.copyBtn.hidden, false);
  assert.equal(h.app.els.roomMembersCount.textContent, '1/4');
  assert.match(textOf(h.app.els.roomMembersList), /房主 · 你/);
  assert.equal(h.app.els.hangupLabel.textContent, '离开');
});

test('waiting for approval: microphone disabled, no media either way, mute respected after', async () => {
  const h = makeHarness();
  await h.app.joinRoom('abc234');
  const ws = h.ws();
  ws.open();
  assert.equal(ws.sent[0].type, 'room_join');
  assert.equal(ws.sent[0].code, 'ABC234');
  ws.message({ type: 'room_waiting', code: 'ABC234' });
  assert.equal(h.app.state.room.phase, 'waiting');
  assert.equal(h.track().enabled, false);
  assert.equal(h.app.els.roomMembersBlock.hidden, true, 'a waiting guest sees no roster');

  const inbound = new h.MockCall(P.a);
  h.peer().emit('call', inbound);
  assert.equal(inbound.closed, true);
  assert.equal(h.peer().calls.length, 0);

  h.app.toggleMute();
  ws.message({
    type: 'room_joined', code: 'ABC234', memberId: 'm2', reconnectToken: 'tok-1', hostId: 'm1',
    members: twoMembers(h), maxMembers: 4, dialMemberIds: ['m1'],
  });
  assert.equal(h.track().enabled, false, 'mute chosen while waiting survives approval');
  assert.equal(h.peer().calls.length, 1);
  assert.equal(h.peer().calls[0].peer, P.a);
  h.app.toggleMute();
  assert.equal(h.track().enabled, true);
});

test('four people: three connections, own audio each, outsiders and duplicates refused', async () => {
  const h = makeHarness();
  const ws = await joinedRoom(h, {
    members: (hh) => [
      member('m1', '甲', P.a), member('m3', '丙', P.c), member('m4', '丁', P.d),
      member('m2', '我', hh.app.state.room.peerId),
    ],
    dialMemberIds: ['m1', 'm3', 'm4'],
  });
  assert.deepEqual(h.peer().calls.map((c) => c.peer), [P.a, P.c, P.d]);
  h.peer().calls.forEach((c) => c.connect());
  assert.equal(h.app.els.roomAudioContainer.children.length, 3);
  assert.ok(h.app.els.roomAudioContainer.children.every((a) => a.srcObject && a.played));
  assert.equal(h.app.els.roomMembersCount.textContent, '4/4');
  assert.equal(h.app.els.statusText.textContent, '已连接');
  assert.equal(h.app.state.call, null, 'room media never touches the contact call slot');

  // An unknown peer id is held unanswered for a few seconds in case
  // a roster is about to explain it, then refused: never answered.
  const outsider = new h.MockCall('e'.repeat(32));
  h.peer().emit('call', outsider);
  assert.equal(outsider.answeredWith, null);
  h.advance(4000);
  assert.equal(outsider.closed, true);
  assert.equal(outsider.answeredWith, null);
  const duplicate = new h.MockCall(P.a);
  h.peer().emit('call', duplicate);
  assert.equal(duplicate.closed, true);
  assert.ok(h.peer().calls.every((c) => !c.closed));

  // One member leaves: only their connection and audio go.
  ws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '甲', P.a), member('m4', '丁', P.d), member('m2', '我', h.app.state.room.peerId)],
  });
  assert.equal(h.peer().calls[1].closed, true);
  assert.equal(h.peer().calls[0].closed, false);
  assert.equal(h.peer().calls[2].closed, false);
  assert.equal(h.app.els.roomAudioContainer.children.length, 2);
  assert.equal(h.app.els.roomMembersCount.textContent, '3/4');
  assert.equal(h.app.state.mode, 'room');

  // A dropped seat is shown, live media is kept, and the returning
  // member (not us) is the one who redials.
  ws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '甲', P.a), member('m4', '丁', P.d, false), member('m2', '我', h.app.state.room.peerId)],
  });
  assert.match(textOf(h.app.els.roomMembersList), /断线重连中/);
  assert.equal(h.peer().calls[2].closed, false);
  // They return on a rebuilt Peer: old media is void, we do not dial.
  const callsBefore = h.peer().calls.length;
  ws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '甲', P.a), member('m4', '丁', P.b), member('m2', '我', h.app.state.room.peerId)],
  });
  assert.equal(h.peer().calls[2].closed, true);
  assert.equal(h.peer().calls.length, callsBefore);
  const redial = new h.MockCall(P.b);
  h.peer().emit('call', redial);
  assert.ok(redial.answeredWith, 'the returning member dials us and is answered');
});

test('host approval list, text-only nicknames, and host transfer', async () => {
  const h = makeHarness();
  await h.app.createRoom();
  const ws = h.ws();
  ws.open();
  ws.message({
    type: 'room_joined', code: 'XYZ789', memberId: 'm1', reconnectToken: 'tok-1', hostId: 'm1',
    members: [member('m1', '朋友', h.peer().id)], maxMembers: 4, dialMemberIds: [],
  });
  ws.message({ type: 'room_requests', requests: [
    { id: 'r1', nickname: '<img src=x onerror=1>' }, { id: 'r2', nickname: '小雨' },
  ] });
  assert.equal(h.app.els.roomRequests.hidden, false);
  assert.equal(h.app.els.roomRequestsList.children.length, 2);
  assert.match(textOf(h.app.els.roomRequestsList), /<img src=x onerror=1>/);
  assert.equal(findAll(h.app.els.roomRequestsList, (e) => e.tagName === 'IMG').length, 0);

  const [first, second] = h.app.els.roomRequestsList.children;
  buttons(first)[0].click(); // 批准
  assert.deepEqual(ws.sent.at(-1), { type: 'room_approve', requestId: 'r1' });
  assert.ok(buttons(first).every((b) => b.disabled), 'no double decision');
  buttons(second)[1].click(); // 拒绝
  assert.deepEqual(ws.sent.at(-1), { type: 'room_reject', requestId: 'r2' });

  // Transfer: a guest who was handed the list early only sees it
  // once a roster makes them host.
  const g = makeHarness();
  const gws = await joinedRoom(g, { members: twoMembers, dialMemberIds: ['m1'] });
  gws.message({ type: 'room_requests', requests: [{ id: 'r9', nickname: '新人' }] });
  assert.equal(g.app.els.roomRequests.hidden, true);
  gws.message({
    type: 'room_roster', hostId: 'm2', maxMembers: 4,
    members: [member('m2', '我', g.app.state.room.peerId)],
  });
  assert.equal(g.app.els.roomRequests.hidden, false);
  assert.match(textOf(g.app.els.roomRequestsList), /新人/);
  assert.match(textOf(g.app.els.roomMembersList), /房主 · 你/);
});

test('only the dialer retries, with backoff and a cap; the room survives', async () => {
  const h = makeHarness();
  await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  assert.equal(h.peer().calls.length, 1);
  for (const delay of [1500, 3000, 6000]) {
    const before = h.peer().calls.length;
    h.peer().calls.at(-1).emit('error', new Error('ice failed'));
    assert.equal(h.app.state.room.members.get('m1').connState, 'retrying');
    h.advance(delay - 1);
    assert.equal(h.peer().calls.length, before);
    h.advance(1);
    assert.equal(h.peer().calls.length, before + 1);
  }
  h.peer().calls.at(-1).emit('error', new Error('ice failed'));
  assert.equal(h.app.state.room.members.get('m1').connState, 'failed');
  assert.match(textOf(h.app.els.roomMembersList), /连接失败/);
  h.advance(120000);
  assert.equal(h.peer().calls.length, 4, 'initial dial plus three retries, then it stops');
  assert.equal(h.app.state.mode, 'room');

  // An unanswered call (refused before the roster landed, say) times
  // out and is retried by the dialer.
  const t = makeHarness();
  await joinedRoom(t, { members: twoMembers, dialMemberIds: ['m1'] });
  t.advance(12000 + 1500);
  assert.equal(t.peer().calls.length, 2);

  // The side that was dialled never dials back.
  const g = makeHarness();
  await joinedRoom(g, { members: twoMembers, dialMemberIds: [] });
  const inbound = new g.MockCall(P.a);
  g.peer().emit('call', inbound);
  assert.ok(inbound.answeredWith);
  inbound.connect();
  inbound.emit('error', new Error('ice failed'));
  g.advance(120000);
  assert.equal(g.peer().calls.length, 0);
  assert.equal(g.app.state.room.members.get('m1').connState, 'failed');
});

test('ping, socket drop, reconnect on the same Peer, redial only what is missing', async () => {
  const h = makeHarness();
  let ws = await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  h.peer().calls[0].connect();
  h.advance(20000);
  assert.ok(ws.sent.some((m) => m.type === 'ping'));

  ws.serverClose();
  assert.equal(h.app.state.room.phase, 'reconnecting');
  assert.equal(h.peer().calls[0].closed, false, 'live media is not torn down for a socket drop');
  h.advance(500);
  await flush();
  ws = h.ws();
  ws.open();
  assert.deepEqual(ws.sent[0], {
    type: 'room_reconnect', code: 'ABC234', memberId: 'm2',
    reconnectToken: 'tok-1', peerId: h.peer().id,
  });
  ws.message({
    type: 'room_joined', code: 'ABC234', memberId: 'm2', reconnectToken: 'tok-2', hostId: 'm1',
    members: twoMembers(h), maxMembers: 4, dialMemberIds: ['m1'],
  });
  assert.equal(h.peer().calls.length, 1, 'a surviving connection is not duplicated');
  assert.equal(h.app.state.room.reconnectToken, 'tok-2');

  // This time the media dies during the drop, so it is redialled.
  ws.serverClose();
  h.peer().calls[0].emit('error', new Error('gone'));
  h.advance(500);
  await flush();
  ws = h.ws();
  ws.open();
  assert.equal(ws.sent[0].reconnectToken, 'tok-2');
  ws.message({
    type: 'room_joined', code: 'ABC234', memberId: 'm2', reconnectToken: 'tok-3', hostId: 'm1',
    members: twoMembers(h), maxMembers: 4, dialMemberIds: ['m1'],
  });
  assert.equal(h.peer().calls.length, 2);
});

test('a destroyed Peer is rebuilt under a new id before reconnecting', async () => {
  const h = makeHarness();
  const ws = await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  const oldPeer = h.peer();
  oldPeer.calls[0].connect();
  oldPeer.destroyed = true;
  ws.serverClose();
  h.advance(500);
  await flush();
  const newPeer = h.peer();
  assert.notEqual(newPeer, oldPeer);
  assert.match(newPeer.id, /^[0-9a-f]{32}$/);
  assert.equal(oldPeer.calls[0].closed, true);
  const ws2 = h.ws();
  ws2.open();
  assert.equal(ws2.sent[0].type, 'room_reconnect');
  assert.equal(ws2.sent[0].peerId, newPeer.id);
  ws2.message({
    type: 'room_joined', code: 'ABC234', memberId: 'm2', reconnectToken: 'tok-2', hostId: 'm1',
    members: twoMembers(h), maxMembers: 4, dialMemberIds: ['m1'],
  });
  assert.equal(newPeer.calls.length, 1);
});

test('full, missing, timed out, rejected and lost rooms land home with a clear message', async () => {
  const cases = [
    [{ type: 'room_error', code: 'room_full', message: 'full' }, /房间已满，最多 4 人/],
    [{ type: 'room_error', code: 'room_not_found', message: 'nope' }, /房间不存在/],
    [{ type: 'room_error', code: 'request_timeout', message: 'late' }, /超时/],
    [{ type: 'room_error', code: 'invalid_request', message: 'bad' }, /无效/],
    [{ type: 'room_rejected', message: '' }, /拒绝/],
  ];
  for (const [msg, pattern] of cases) {
    const h = makeHarness();
    await h.app.joinRoom('ABC234');
    h.ws().open();
    h.ws().message({ type: 'room_waiting', code: 'ABC234' });
    h.ws().message(msg);
    assert.equal(h.app.state.mode, null, msg.code || msg.type);
    assert.equal(h.app.els.home.hidden, false);
    assert.match(h.app.els.homeError.textContent, pattern);
    assert.equal(h.app.els.roomInput.value, 'ABC234');
    assert.equal(h.peer().destroyed, true);
    assert.equal(h.track().stopped, true);
  }

  // Reconnect refused after the grace: home, not a zombie room.
  const h = makeHarness();
  const ws = await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  ws.serverClose();
  h.advance(500);
  await flush();
  h.ws().open();
  h.ws().message({ type: 'room_error', code: 'reconnect_failed', message: 'gone' });
  assert.equal(h.app.state.mode, null);
  assert.match(h.app.els.homeError.textContent, /未能恢复/);

  // But a full room while approving does not throw the host out.
  const g = makeHarness();
  await g.app.createRoom();
  g.ws().open();
  g.ws().message({
    type: 'room_joined', code: 'XYZ789', memberId: 'm1', reconnectToken: 'tok-1', hostId: 'm1',
    members: [member('m1', '朋友', g.peer().id)], maxMembers: 4, dialMemberIds: [],
  });
  g.ws().message({ type: 'room_error', code: 'room_full', message: 'full' });
  assert.equal(g.app.state.mode, 'room');
  assert.match(g.app.els.roomError.textContent, /房间已满/);
});

test('leave cleans up socket, Peer, audio and timers; rooms and contact calls exclude each other', async () => {
  const h = makeHarness();
  const ws = await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  h.peer().calls[0].connect();
  h.app.state.wsState = 'connected';
  await h.app.startContactCall({ id: 'c1', nickname: '甲', online: true });
  assert.equal(h.app.state.mode, 'room', 'a contact call cannot start inside a room');
  assert.equal(h.app.state.contactCall, null);

  h.app.hangup();
  assert.deepEqual(ws.sent.at(-1), { type: 'room_leave' });
  assert.equal(ws.readyState, 3);
  assert.equal(h.peer().destroyed, true);
  assert.equal(h.track().stopped, true);
  assert.equal(h.app.els.roomAudioContainer.children.length, 0);
  assert.equal(h.app.els.roomMembersBlock.hidden, true);
  assert.equal(h.app.state.mode, null);
  assert.equal(h.app.state.room, null);
  const sockets = h.roomSockets().length;
  h.advance(120000);
  await flush();
  assert.equal(h.roomSockets().length, sockets, 'no timer resurrects a room we left');
  assert.equal(h.peer().calls.length, 1);
});

test('contact call still works end to end', async () => {
  const h = makeHarness();
  const sent = [];
  h.app.state.ws = { readyState: 1, send: (d) => sent.push(JSON.parse(d)) };
  h.app.state.wsState = 'connected';
  await h.app.startContactCall({ id: 'c1', nickname: '朋友甲', online: true });
  assert.equal(sent[0].type, 'call_request');
  assert.match(sent[0].peerId, /^[0-9a-f]{32}$/);
  assert.equal(h.track().enabled, false, 'silent until accepted');
  assert.equal(h.app.els.roomMembersBlock.hidden, true);
  assert.equal(h.app.els.roomRequests.hidden, true);

  h.app.handleCallAccepted({ callId: 'call1', peerId: 'f'.repeat(32) });
  assert.equal(h.track().enabled, true);
  assert.equal(h.peer().calls.length, 1);
  h.peer().calls[0].connect();
  assert.ok(h.app.els.remoteAudio.srcObject);
  assert.equal(h.app.els.statusText.textContent, '已连接');
  h.app.hangup();
  assert.deepEqual(sent.at(-1), { type: 'call_end', callId: 'call1' });
  assert.equal(h.app.state.mode, null);
  assert.equal(h.peer().destroyed, true);
});

test('web and app copies are identical; Cloudflare STUN only, no innerHTML', () => {
  for (const name of ['index.html', 'app.js', 'styles.css']) {
    assert.equal(
      fs.readFileSync(path.join(ROOT, 'app-voice', 'www', name), 'utf8'),
      fs.readFileSync(path.join(ROOT, 'web', name), 'utf8'),
      name,
    );
  }
  assert.ok(APP_JS.includes('stun:stun.cloudflare.com:3478'));
  assert.ok(!APP_JS.includes('stun.l.google.com'));
  assert.ok(!APP_JS.includes('innerHTML'));
  assert.ok(APP_JS.includes('config: { iceServers: state.iceServers }'));
});

test('a call that beats its roster is held, then answered; interrupted media is replaced', async () => {
  // Newcomer dials us before the roster naming them lands.
  const h = makeHarness();
  const ws = await joinedRoom(h, { members: twoMembers, dialMemberIds: ['m1'] });
  h.peer().calls[0].connect();
  const early = new h.MockCall(P.c);
  h.peer().emit('call', early);
  assert.equal(early.closed, false);
  assert.equal(early.answeredWith, null, 'held, not answered on trust');
  ws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '房主甲', P.a), member('m2', '我', h.app.state.room.peerId),
      member('m3', '丙', P.c)],
  });
  assert.ok(early.answeredWith, 'the roster explained the call, so it is answered');
  assert.equal(h.peer().calls.length, 1, 'and we never dialled them back');

  // A returning member on a rebuilt Peer, same race with a new id.
  const g = makeHarness();
  const gws = await joinedRoom(g, { members: twoMembers, dialMemberIds: ['m1'] });
  g.peer().calls[0].connect();
  const redial = new g.MockCall(P.b);
  g.peer().emit('call', redial);
  gws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '房主甲', P.b), member('m2', '我', g.app.state.room.peerId)],
  });
  assert.equal(g.peer().calls[0].closed, true, 'media to the old peer id is void');
  assert.ok(redial.answeredWith);

  // PeerJS close() tells the other side nothing, so a dialer retry
  // can arrive while our half still looks merely interrupted.
  const r = makeHarness();
  await joinedRoom(r, { members: twoMembers, dialMemberIds: [] });
  const first = new r.MockCall(P.a);
  r.peer().emit('call', first);
  first.connect();
  first.peerConnection.setIce('disconnected');
  assert.equal(r.app.state.room.members.get('m1').connState, 'interrupted');
  const retry = new r.MockCall(P.a);
  r.peer().emit('call', retry);
  assert.equal(first.closed, true);
  assert.ok(retry.answeredWith, 'the live retry replaces the interrupted call');
});

test('a disconnected member in dialMemberIds is not dialled; they dial on return', async () => {
  const h = makeHarness();
  const ws = await joinedRoom(h, {
    members: (hh) => [member('m1', '房主甲', P.a), member('m3', '丙', P.c, false),
      member('m2', '我', hh.app.state.room.peerId)],
    dialMemberIds: ['m1', 'm3'],
  });
  assert.deepEqual(h.peer().calls.map((c) => c.peer), [P.a], 'no dial to a dropped seat');
  h.peer().calls[0].connect();
  ws.message({
    type: 'room_roster', hostId: 'm1', maxMembers: 4,
    members: [member('m1', '房主甲', P.a), member('m3', '丙', P.c),
      member('m2', '我', h.app.state.room.peerId)],
  });
  assert.equal(h.peer().calls.length, 1, 'the returning member dials, not us');
  const incoming = new h.MockCall(P.c);
  h.peer().emit('call', incoming);
  assert.ok(incoming.answeredWith);
});

test('waiting rejects a contact call, misread codes are caught, a refused reconnect ends the room', async () => {
  const bad = makeHarness();
  await bad.app.joinRoom('ABCDEO'); // O is not in the server alphabet
  assert.match(bad.app.els.homeError.textContent, /6 位房间码/);
  assert.equal(bad.app.state.mode, null);
  assert.equal(bad.micCalls(), 0);

  const h = makeHarness();
  const sent = [];
  h.app.state.ws = { readyState: 1, send: (d) => sent.push(JSON.parse(d)) };
  await h.app.joinRoom('ABC234');
  h.ws().open();
  h.ws().message({ type: 'room_waiting', code: 'ABC234' });
  h.app.handleIncomingContactCall({ callId: 'c1', from: { id: 'u1', nickname: '甲' }, peerId: P.a });
  assert.deepEqual(sent.at(-1), { type: 'call_reject', callId: 'c1' });
  assert.equal(h.app.state.incomingContact, null);
  assert.equal(h.track().enabled, false, 'still silent while waiting');

  // Rate limited (or any error) answering a reconnect: the socket is
  // open and idle, so staying would mean reconnecting forever.
  const g = makeHarness();
  const ws = await joinedRoom(g, { members: twoMembers, dialMemberIds: ['m1'] });
  ws.serverClose();
  g.advance(500);
  await flush();
  g.ws().open();
  g.ws().message({ type: 'room_error', code: 'rate_limited', message: 'slow down' });
  assert.equal(g.app.state.mode, null);
  assert.equal(g.app.els.home.hidden, false);
  assert.match(g.app.els.homeError.textContent, /太频繁/);
  assert.equal(g.peer().destroyed, true);
});
