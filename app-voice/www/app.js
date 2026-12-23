'use strict';

const els = {
  home: document.getElementById('home-view'),
  room: document.getElementById('room-view'),
  create: document.getElementById('create-btn'),
  createLabel: document.getElementById('create-label'),
  joinForm: document.getElementById('join-form'),
  roomInput: document.getElementById('room-input'),
  homeError: document.getElementById('home-error'),
  roomError: document.getElementById('room-error'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  roomCodeBlock: document.getElementById('room-code-block'),
  roomLabel: document.getElementById('room-label'),
  roomCode: document.getElementById('room-code'),
  copyBtn: document.getElementById('copy-btn'),
  roomHint: document.getElementById('room-hint'),
  voiceStage: document.getElementById('remote-audio-wrap'),
  muteBtn: document.getElementById('mute-btn'),
  hangupBtn: document.getElementById('hangup-btn'),
  hangupLabel: document.getElementById('hangup-label'),
  remoteAudio: document.getElementById('remote-audio'),
  roomNickname: document.getElementById('room-nickname-input'),
  roomRequests: document.getElementById('room-requests'),
  roomRequestsList: document.getElementById('room-requests-list'),
  roomMembersBlock: document.getElementById('room-members-block'),
  roomMembersCount: document.getElementById('room-members-count'),
  roomMembersList: document.getElementById('room-members-list'),
  roomAudioContainer: document.getElementById('room-audio-container'),
  presenceStatus: document.getElementById('presence-status'),
  presenceDot: document.getElementById('presence-dot'),
  presenceText: document.getElementById('presence-text'),
  reconnectBtn: document.getElementById('reconnect-btn'),
  contactIncoming: document.getElementById('contact-incoming'),
  contactIncomingName: document.getElementById('contact-incoming-name'),
  contactAcceptBtn: document.getElementById('contact-accept-btn'),
  contactRejectBtn: document.getElementById('contact-reject-btn'),
  invitePanel: document.getElementById('invite-panel'),
  invitePanelText: document.getElementById('invite-panel-text'),
  inviteAcceptBtn: document.getElementById('invite-accept-btn'),
  inviteCancelBtn: document.getElementById('invite-cancel-btn'),
  contactSetup: document.getElementById('contact-setup'),
  nicknameForm: document.getElementById('nickname-form'),
  nicknameInput: document.getElementById('nickname-input'),
  nicknameSubmit: document.getElementById('nickname-submit'),
  contactMain: document.getElementById('contact-main'),
  myAvatar: document.getElementById('my-avatar'),
  myNickname: document.getElementById('my-nickname'),
  renameBtn: document.getElementById('rename-btn'),
  renameForm: document.getElementById('rename-form'),
  renameInput: document.getElementById('rename-input'),
  renameSubmit: document.getElementById('rename-submit'),
  renameCancel: document.getElementById('rename-cancel'),
  inviteBtn: document.getElementById('invite-btn'),
  inviteResult: document.getElementById('invite-result'),
  inviteLink: document.getElementById('invite-link'),
  copyInviteBtn: document.getElementById('copy-invite-btn'),
  inviteExpiry: document.getElementById('invite-expiry'),
  contactsList: document.getElementById('contacts-list'),
  contactsEmpty: document.getElementById('contacts-empty'),
  contactsNotice: document.getElementById('contacts-notice'),
  contactsError: document.getElementById('contacts-error'),
};

const IDENTITY_KEY = 'voice-contacts-identity-v1';
const ROOM_NICKNAME_KEY = 'voice-room-nickname-v1';
const WS_PING_MS = 20000;
// Group room: the server holds a dropped member's seat for 20 seconds,
// so every reconnect attempt has to start inside that window.
const ROOM_RECONNECT_GRACE_MS = 20000;
const ROOM_CONNECT_TIMEOUT_MS = 12000;
const ROOM_ICE_GRACE_MS = 5000;
const ROOM_RETRY_DELAYS_MS = [1500, 3000, 6000];
const ROOM_MAX_RECONNECT_ATTEMPTS = 6;
// How long an unanswered call from a peer id the roster does not name
// yet is held, waiting for the roster that explains it.
const ROOM_INCOMING_HOLD_MS = 4000;

const state = {
  // Media / WebRTC, shared by the room-code flow and contact calls.
  // mode is set before any await, so it doubles as the "busy" guard
  // against double clicks and against a contact call landing on top
  // of a room (or the other way round).
  mode: null, // null | 'room' | 'contact'
  peer: null,
  call: null,
  localStream: null,
  roomCode: '',
  muted: false,
  iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }],
  connectTimer: null,
  wakeLock: null,
  peerReconnectTimer: null,
  // Group room context, kept entirely apart from the contact call
  // above: its own socket, roster and one media connection per other
  // member (at most three). The object's identity is the generation
  // check every async room step re-validates, exactly like
  // contactCall. state.call stays the contact call's alone.
  room: null,
  // Contacts identity and presence.
  identity: null, // { id, secret, nickname } from localStorage
  contacts: [],
  ws: null,
  wsState: 'offline', // offline | connecting | connected | taken-over
  wsConnecting: false,
  wsTakenOver: false,
  wsReconnectTimer: null,
  wsReconnectAttempt: 0,
  wsPingTimer: null,
  // Contact call state machine. incomingContact is a ringing call we
  // have not touched yet (no microphone, no Peer); contactCall starts
  // the moment we call someone or tap accept, and its object identity
  // is the generation check every async step re-validates.
  incomingContact: null, // { callId, from: { id, nickname }, peerId }
  contactCall: null,
  contactTimer: null,
  pendingCancels: [], // call_requests cancelled before call_ringing named them
  // Invite link being processed, if any.
  pendingInviteToken: '',
  invitePreview: null,
  inviteBusy: false,
};

const callService = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CallForeground;

async function startCallService() {
  if (!callService) return;
  try { await callService.start(); } catch {}
}

async function stopCallService() {
  if (!callService) return;
  try { await callService.stop(); } catch {}
}

function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || state.wakeLock) return;
  try {
    navigator.wakeLock.request('screen').then((lock) => {
      state.wakeLock = lock;
      lock.addEventListener('release', () => { if (state.wakeLock === lock) state.wakeLock = null; });
    }).catch(() => {});
  } catch {}
}

function releaseWakeLock() {
  if (state.wakeLock) {
    try { state.wakeLock.release(); } catch {}
    state.wakeLock = null;
  }
}

function enableMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: '轻声 · 语音通话中' });
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.setActionHandler('pause', () => { if (!state.muted) toggleMute(); });
    navigator.mediaSession.setActionHandler('play', () => { if (state.muted) toggleMute(); });
  } catch {}
}

function disableMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try { navigator.mediaSession.playbackState = 'none'; navigator.mediaSession.metadata = null; } catch {}
}

// Contact calls and group rooms use a fresh 128-bit hex Peer id per
// session. It is only ever handed to the other side through the
// signalling (a room code is never a Peer id any more), and guessing
// it is not a practical way into a call.
function randomPeerId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function setStatus(text, kind) {
  els.statusText.textContent = text;
  els.statusDot.className = 'dot' + (kind ? ` is-${kind}` : '');
  els.voiceStage.classList.toggle('is-connected', kind === 'connected');
}

function showError(el, message) {
  el.textContent = message;
  el.hidden = false;
}

function clearError(el) {
  el.textContent = '';
  el.hidden = true;
}

function setContactsNotice(message) {
  clearError(els.contactsError);
  if (message) showError(els.contactsNotice, message);
  else clearError(els.contactsNotice);
}

function setContactsError(message) {
  clearError(els.contactsNotice);
  if (message) showError(els.contactsError, message);
  else clearError(els.contactsError);
}

function applyLocalAudioState() {
  if (!state.localStream) return;
  let enabled = !state.muted;
  if (state.contactCall) {
    // Caller: silent until the callee accepts. Callee: silent until
    // the accept has actually been sent. micEnabled carries that.
    enabled = enabled && state.contactCall.micEnabled;
  } else if (state.room) {
    // Disabled while preparing and while waiting for the host to
    // approve, so knowing the room code is never enough to be heard
    // (and a waiting guest is never connected to anyone either).
    enabled = enabled && state.room.micAllowed;
  }
  state.localStream.getAudioTracks().forEach((track) => { track.enabled = enabled; });
}

function humanMediaError(err) {
  if (!err) return '无法访问麦克风。';
  if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
    return '麦克风权限被拒绝。请在浏览器设置中允许麦克风后重试。';
  }
  if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
    return '没有找到麦克风设备。';
  }
  if (err.name === 'NotReadableError') {
    return '麦克风被其他应用占用，或系统拒绝访问。';
  }
  if (!window.isSecureContext) {
    return '当前页面不是 HTTPS/localhost，浏览器禁止使用麦克风。';
  }
  return `无法访问麦克风：${err.message || err.name || '未知错误'}`;
}

function errorMessage(err) {
  if (err && err.type) return humanPeerError(err);
  if (err && err.name && err.name !== 'Error') return humanMediaError(err);
  if (err && err.message) return err.message;
  return '操作失败，请稍后重试。';
}

function humanPeerError(err) {
  switch (err && err.type) {
    case 'peer-unavailable':
      return state.mode === 'contact'
        ? '对方的连接已断开，请重试。'
        : '房间不存在，或对方已经离开。请核对房间码。';
    case 'unavailable-id':
      return '连接标识已被占用，正在换一个。';
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return '无法连接信令服务器，请检查网络后重试。';
    case 'webrtc':
      return '语音通道建立失败，可能是网络限制导致。请换网络或稍后重试。';
    default:
      return '连接出现错误，请稍后重试。';
  }
}

async function loadIceServers() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch('/api/ice', { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      state.iceServers = data.iceServers;
    }
  } catch {
    // Keep STUN defaults; a slow ICE endpoint must not block the UI.
  } finally {
    clearTimeout(timer);
  }
}

async function getMicrophone() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('当前浏览器不支持麦克风访问。');
  }
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });
}

function setLocalStream(stream) {
  state.localStream = stream;
  stream.getAudioTracks().forEach((track) => {
    track.addEventListener('ended', () => {
      // track.stop() during our own cleanup does not fire this; it
      // means the device or system took the microphone away.
      if (state.localStream !== stream) return;
      handleLocalMediaEnded();
    });
  });
  applyLocalAudioState();
}

function handleLocalMediaEnded() {
  if (state.contactCall) {
    notifyContactCallExit(state.contactCall);
    finishContactCall('麦克风已断开，通话已结束。', 'error');
  } else if (state.mode === 'room' && state.room) {
    sendRoomWs(state.room, { type: 'room_leave' });
    resetToHome();
    showError(els.homeError, '麦克风已断开，通话已结束。');
  }
}

function peerOptions() {
  const secure = location.protocol === 'https:';
  const port = location.port ? Number(location.port) : secure ? 443 : 80;
  return {
    host: location.hostname,
    port,
    path: '/peerjs',
    secure,
    debug: 0,
    config: { iceServers: state.iceServers },
  };
}

function createPeer(id) {
  return new Promise((resolve, reject) => {
    const peer = new Peer(id, peerOptions());
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { peer.destroy(); } catch {}
      reject(new Error('连接信令服务器超时，请检查网络后重试。'));
    }, 12000);

    peer.once('open', () => {
      settled = true;
      clearTimeout(timer);
      resolve(peer);
    });

    peer.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { peer.destroy(); } catch {}
        reject(err);
      }
    });
  });
}

function restoreCallHint() {
  const ctx = state.contactCall;
  if (ctx) {
    if (state.call) return; // bindCall owns the wording from here
    if (ctx.role === 'caller' && !ctx.accepted) {
      setStatus(`正在呼叫 ${ctx.nickname}`, 'waiting');
      els.roomHint.textContent = '等待对方接听…对方接听前听不到你的麦克风。';
    } else {
      setStatus('正在连接…', 'waiting');
      els.roomHint.textContent = '正在建立语音通道…';
    }
  }
}

function bindPeerEvents(peer) {
  peer.on('error', (err) => {
    if (state.peer !== peer) return;
    if (state.room && state.mode === 'room') {
      // One member's Peer vanishing is that member's problem, never
      // the whole room's. PeerJS names the unreachable peer in the
      // message, which is enough to find the one connection to drop
      // (and, if we were its dialer, retry).
      if (err && err.type === 'peer-unavailable') {
        const ctx = state.room;
        const member = [...ctx.members.values()].find((m) => (
          m.peerId && String(err.message || '').includes(m.peerId)
        ));
        if (member && member.call) dropRoomConnection(ctx, member, member.call, true);
      } else if (err && err.type !== 'unavailable-id') {
        showError(els.roomError, humanPeerError(err));
      }
      return;
    }
    if (err && err.type === 'peer-unavailable') {
      clearTimeout(state.connectTimer);
      if (state.contactCall) {
        // The callee's Peer vanished between accept and our call.
        const ctx = state.contactCall;
        if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
        finishContactCall('对方的连接已断开，请重试。', 'error');
      }
    } else if (err && err.type !== 'unavailable-id') {
      showError(els.roomError, humanPeerError(err));
    }
  });

  // The initial 'open' already happened inside createPeer, so this
  // only fires after a signalling reconnect.
  peer.on('open', () => {
    if (state.peer !== peer) return;
    clearError(els.roomError);
    if (state.room && state.mode === 'room') renderRoom(state.room);
    else restoreCallHint();
  });

  peer.on('disconnected', () => {
    if (state.peer !== peer) return;
    if (state.peerReconnectTimer) clearTimeout(state.peerReconnectTimer);
    state.peerReconnectTimer = setTimeout(() => {
      state.peerReconnectTimer = null;
      if (state.peer === peer && peer.disconnected && !peer.destroyed) {
        try { peer.reconnect(); } catch {}
      }
    }, 800);
    if (state.room && state.mode === 'room') {
      // Established media does not need the signalling socket; say so
      // without tearing any member's connection down.
      showError(els.roomError, '信令连接断开，正在自动重连…已建立的语音不受影响。');
      return;
    }
    els.roomHint.textContent = '信令连接断开，正在自动重连…';
    const pc = state.call && state.call.peerConnection;
    if (!pc || (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed')) {
      setStatus('连接中断', 'error');
    }
  });
}

// Contact calls only. Group rooms bind each member separately in
// bindRoomCall, so a room connection can never touch state.call.
function bindCall(call) {
  const ctx = state.contactCall;
  if (!ctx) return;
  const pc = call.peerConnection;
  if (pc) {
    let recoveryAttempts = 0;
    let recoveryTimer = null;

    const tryRecover = () => {
      if (!state.call || state.call.peerConnection !== pc) return;
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') return;
      if (recoveryAttempts < 2) {
        recoveryAttempts += 1;
        try { pc.restartIce(); } catch {}
        setStatus('正在重连…', 'waiting');
        els.roomHint.textContent = '连接中断，正在尝试自动重连…';
        recoveryTimer = setTimeout(() => { recoveryTimer = null; tryRecover(); }, 3000);
      } else {
        setStatus('连接失败', 'error');
        els.roomHint.textContent = '连接中断，自动重连未成功，请挂断后重新呼叫。';
      }
    };

    const syncConnectionState = () => {
      if (state.contactCall !== ctx) return;
      const s = pc.iceConnectionState;
      if (s === 'connected' || s === 'completed') {
        recoveryAttempts = 0;
        if (recoveryTimer) { clearTimeout(recoveryTimer); recoveryTimer = null; }
        ctx.stage = 'active';
        setStatus('已连接', 'connected');
        els.roomHint.textContent = '正在通话中（已申请屏幕常亮）';
        requestWakeLock();
        enableMediaSession();
        startCallService();
      } else if (s === 'failed') {
        setStatus('连接失败', 'error');
        els.roomHint.textContent = '语音通道建立失败，正在尝试重连…';
        showError(els.roomError, '无法建立语音通道：网络无法直连，可能需要在服务端配置 TURN 中继。');
        tryRecover();
      } else if (s === 'disconnected') {
        setStatus('连接中断', 'error');
        els.roomHint.textContent = '连接中断，正在尝试自动重连…';
        if (!recoveryTimer) recoveryTimer = setTimeout(() => { recoveryTimer = null; tryRecover(); }, 1500);
      }
    };
    pc.addEventListener('iceconnectionstatechange', syncConnectionState);
    syncConnectionState();
  }

  call.on('stream', (remoteStream) => {
    if (state.contactCall !== ctx) return;
    els.remoteAudio.srcObject = remoteStream;
    els.remoteAudio.play().catch(() => {
      els.roomHint.textContent = '已连接。若听不到声音，请点一下页面任意位置。';
    });
    clearTimeout(state.connectTimer);
    if (!pc || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      ctx.stage = 'active';
      setStatus('已连接', 'connected');
      els.roomHint.textContent = '正在通话中';
    } else {
      els.roomHint.textContent = '已收到音频流，正在建立连接…';
    }
  });

  call.on('close', () => {
    clearTimeout(state.connectTimer);
    if (state.call !== call || state.contactCall !== ctx) return;
    // The server's call_ended may still be in flight; sending our
    // own end frees the call either way and a stray call_error for
    // a call we no longer have is ignored.
    if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
    finishContactCall('通话已结束。');
  });

  call.on('error', (err) => {
    clearTimeout(state.connectTimer);
    if (state.contactCall !== ctx) return;
    if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
    finishContactCall(humanPeerError(err), 'error');
  });
}

function startConnectTimer() {
  clearTimeout(state.connectTimer);
  const call = state.call;
  const ctx = state.contactCall;
  if (!ctx) return;
  state.connectTimer = setTimeout(() => {
    if (!call || state.call !== call || state.contactCall !== ctx) return;
    const pc = call.peerConnection;
    if (pc && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')) return;
    if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
    finishContactCall('连接超时：语音通道未能建立，请换网络或稍后重试。', 'error');
  }, 60000);
}

function showCallView() {
  els.home.hidden = true;
  els.room.hidden = false;
  clearError(els.roomError);
  clearError(els.homeError);
}

function showRoom(code) {
  state.roomCode = code || '';
  els.roomLabel.textContent = '房间码';
  els.roomCodeBlock.classList.remove('is-contact');
  els.room.classList.add('is-group');
  els.roomCode.textContent = code || '------';
  els.copyBtn.hidden = !code;
  els.hangupLabel.textContent = '离开';
  showCallView();
}

function hideRoomPanels() {
  els.room.classList.remove('is-group');
  els.roomRequests.hidden = true;
  els.roomRequestsList.replaceChildren();
  els.roomMembersBlock.hidden = true;
  els.roomMembersList.replaceChildren();
  els.roomMembersCount.textContent = '0/4';
  els.roomAudioContainer.replaceChildren();
}

function showContactCall(ctx) {
  els.roomLabel.textContent = '联系人';
  els.roomCodeBlock.classList.add('is-contact');
  els.roomCode.textContent = ctx.nickname;
  els.copyBtn.hidden = true;
  hideRoomPanels();
  updateHangupLabel();
  showCallView();
}

function updateHangupLabel() {
  const ctx = state.contactCall;
  els.hangupLabel.textContent = ctx && ctx.role === 'caller' && !ctx.accepted ? '取消' : '挂断';
}

/* ------------------------------------------------------------------ */
/* Group rooms: up to four people, full mesh                           */
/*                                                                     */
/* The room socket (/api/rooms/ws) owns the roster, host approval     */
/* and the reconnect seat; media is one PeerJS connection per other   */
/* member, so at most three. Who dials whom is the server's call:     */
/* room_joined names dialMemberIds (a newcomer dials the people       */
/* already there, a returning member redials), which is what keeps    */
/* two phones from calling each other at once. Only the designated    */
/* dialer ever retries a dropped connection.                          */
/*                                                                     */
/* preparing -> waiting (join only, microphone disabled, no media     */
/*   in either direction) -> joined <-> reconnecting                  */
/* ------------------------------------------------------------------ */

function defaultRoomNickname() {
  let stored = '';
  try { stored = localStorage.getItem(ROOM_NICKNAME_KEY) || ''; } catch {}
  // The contacts nickname first, then the last room nickname used on
  // this device. No account either way.
  for (const candidate of [state.identity && state.identity.nickname, stored]) {
    const cleaned = cleanNickname(candidate);
    if (cleaned) return Array.from(cleaned).slice(0, 24).join('');
  }
  return '朋友';
}

function syncRoomNicknameInput() {
  if (els.roomNickname.dataset.edited) return;
  els.roomNickname.value = defaultRoomNickname();
}

function readRoomNickname() {
  const nickname = cleanNickname(els.roomNickname.value);
  const length = Array.from(nickname).length;
  if (length < 1 || length > 24) {
    showError(els.homeError, '房间昵称需要 1–24 个字符。');
    els.roomNickname.focus();
    return '';
  }
  els.roomNickname.value = nickname;
  try { localStorage.setItem(ROOM_NICKNAME_KEY, nickname); } catch {}
  return nickname;
}

function newRoomContext(intent, code, nickname) {
  return {
    intent, // 'create' | 'join'
    code: code || '',
    nickname,
    peerId: '',
    phase: 'preparing', // preparing | waiting | joined | reconnecting
    micAllowed: false,
    memberId: '',
    reconnectToken: '',
    hostId: '',
    members: new Map(), // id -> member, including ourselves
    requests: [],
    maxMembers: 4,
    ws: null,
    wsPingTimer: null,
    wsConnectTimer: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    disconnectedAt: 0,
    joinedOnce: false,
    pendingIncoming: [], // { call, timer }, held for a roster, never answered
    leaving: false,
    powerActive: false,
  };
}

async function createRoom() {
  if (state.mode || state.incomingContact) return;
  clearError(els.homeError);
  const nickname = readRoomNickname();
  if (!nickname) return;
  els.create.disabled = true;
  els.createLabel.textContent = '正在准备…';
  try {
    await startRoom(newRoomContext('create', '', nickname));
  } finally {
    els.create.disabled = false;
    els.createLabel.textContent = '创建房间';
  }
}

async function joinRoom(code) {
  if (state.mode || state.incomingContact) return;
  clearError(els.homeError);
  const normalized = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  // The server's alphabet, without 0/O and 1/I: catching a misread
  // code here says so, where the server could only call it invalid.
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(normalized)) {
    showError(els.homeError, '请输入 6 位房间码（没有 0、O、1、I）。');
    return;
  }
  const nickname = readRoomNickname();
  if (!nickname) return;
  const joinBtn = els.joinForm.querySelector('button');
  joinBtn.disabled = true;
  joinBtn.textContent = '连接中…';
  try {
    await startRoom(newRoomContext('join', normalized, nickname));
  } finally {
    joinBtn.disabled = false;
    joinBtn.textContent = '加入';
  }
}

async function startRoom(ctx) {
  // mode is set before any await, so a contact call cannot land on
  // top of a room that is still opening its microphone.
  state.mode = 'room';
  state.room = ctx;
  try {
    const stream = await getMicrophone();
    if (state.room !== ctx) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    setLocalStream(stream); // disabled until joined: see micAllowed
    // TURN credentials are short-lived: fetch them now, not at page
    // load, so visitors who never call do not mint credentials and a
    // page left open for hours does not start with expired ones.
    await loadIceServers();
    if (state.room !== ctx) return;
    if (!await makeRoomPeer(ctx)) return;
    showRoom(ctx.code);
    renderRoom(ctx);
    connectRoomWs(ctx, ctx.intent === 'create'
      ? { type: 'room_create', nickname: ctx.nickname, peerId: ctx.peerId }
      : { type: 'room_join', code: ctx.code, nickname: ctx.nickname, peerId: ctx.peerId });
  } catch (err) {
    if (state.room === ctx) failRoom(ctx, errorMessage(err));
  }
}

// A fresh random Peer id, never the room code. Also used to rebuild
// the Peer after it was destroyed, in which case ctx.peerId changes
// and the reconnect message is what tells the room the new one.
async function makeRoomPeer(ctx) {
  let peer = null;
  let lastError = null;
  for (let i = 0; i < 2 && !peer; i += 1) {
    ctx.peerId = randomPeerId();
    try {
      peer = await createPeer(ctx.peerId);
    } catch (err) {
      lastError = err;
      if (!err || err.type !== 'unavailable-id') throw err;
    }
  }
  if (!peer) throw lastError || new Error('无法连接信令服务器，请稍后重试。');
  if (state.room !== ctx) {
    try { peer.destroy(); } catch {}
    return false;
  }
  state.peer = peer;
  bindPeerEvents(peer);
  peer.on('call', (call) => handleRoomIncomingCall(ctx, call));
  return true;
}

function sendRoomWs(ctx, payload) {
  if (ctx && ctx.ws && ctx.ws.readyState === WebSocket.OPEN) {
    try {
      ctx.ws.send(JSON.stringify(payload));
      return true;
    } catch {}
  }
  return false;
}

function clearRoomSocketTimers(ctx) {
  if (ctx.wsPingTimer) { clearInterval(ctx.wsPingTimer); ctx.wsPingTimer = null; }
  if (ctx.wsConnectTimer) { clearTimeout(ctx.wsConnectTimer); ctx.wsConnectTimer = null; }
}

function connectRoomWs(ctx, firstPayload) {
  if (state.room !== ctx || ctx.leaving) return;
  let socket;
  try {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${location.host}/api/rooms/ws`);
  } catch {
    if (ctx.joinedOnce) scheduleRoomReconnect(ctx);
    else failRoom(ctx, '无法连接房间服务器，请检查网络后重试。');
    return;
  }
  ctx.ws = socket;
  // A socket stuck in CONNECTING must not eat the whole reconnect
  // grace (or leave the first join spinning forever).
  ctx.wsConnectTimer = setTimeout(() => {
    ctx.wsConnectTimer = null;
    if (ctx.ws === socket && socket.readyState !== WebSocket.OPEN) {
      try { socket.close(); } catch {}
    }
  }, ctx.joinedOnce ? 5000 : 10000);

  socket.addEventListener('open', () => {
    if (state.room !== ctx || ctx.ws !== socket) { try { socket.close(); } catch {} return; }
    if (ctx.wsConnectTimer) { clearTimeout(ctx.wsConnectTimer); ctx.wsConnectTimer = null; }
    try { socket.send(JSON.stringify(firstPayload)); } catch {}
    if (ctx.wsPingTimer) clearInterval(ctx.wsPingTimer);
    ctx.wsPingTimer = setInterval(() => {
      if (ctx.ws === socket) sendRoomWs(ctx, { type: 'ping' });
    }, WS_PING_MS);
  });

  socket.addEventListener('message', (event) => {
    if (state.room !== ctx || ctx.ws !== socket) return;
    let msg = null;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && typeof msg.type === 'string') handleRoomMessage(ctx, msg);
  });

  socket.addEventListener('close', () => {
    if (ctx.ws !== socket) return;
    ctx.ws = null;
    clearRoomSocketTimers(ctx);
    if (state.room !== ctx || ctx.leaving) return;
    if (ctx.joinedOnce && ctx.memberId && ctx.reconnectToken) {
      scheduleRoomReconnect(ctx);
    } else {
      // Never got a seat (or still waiting for approval): there is
      // nothing to reconnect to.
      failRoom(ctx, ctx.phase === 'waiting'
        ? '等待批准时连接断开了，请重新加入。'
        : '房间连接已断开，请重试。');
    }
  });

  socket.addEventListener('error', () => {}); // close always follows
}

function scheduleRoomReconnect(ctx) {
  if (state.room !== ctx || ctx.leaving || ctx.reconnectTimer) return;
  if (!ctx.disconnectedAt) ctx.disconnectedAt = Date.now();
  ctx.phase = 'reconnecting';
  renderRoom(ctx);
  const remaining = ROOM_RECONNECT_GRACE_MS - (Date.now() - ctx.disconnectedAt);
  if (remaining <= 0 || ctx.reconnectAttempt >= ROOM_MAX_RECONNECT_ATTEMPTS) {
    failRoom(ctx, '房间连接已断开，未能恢复。请重新加入。');
    return;
  }
  const backoff = Math.min(8000, 500 * 2 ** ctx.reconnectAttempt);
  ctx.reconnectAttempt += 1;
  const delay = Math.min(backoff, Math.max(0, remaining - 250));
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null;
    reconnectRoom(ctx);
  }, delay);
}

async function reconnectRoom(ctx) {
  if (state.room !== ctx || ctx.leaving) return;
  if (Date.now() - ctx.disconnectedAt >= ROOM_RECONNECT_GRACE_MS) {
    failRoom(ctx, '房间连接已断开，未能恢复。请重新加入。');
    return;
  }
  try {
    if (!state.peer || state.peer.destroyed) {
      // The old Peer id is gone with it, so every media connection
      // on it is already dead. Rebuild under a new id and let the
      // reconnect message hand that id to the room; room_joined then
      // says whom to redial.
      clearPendingIncoming(ctx);
      ctx.members.forEach((member) => {
        clearMemberRetry(member);
        closeRoomConnection(member);
        if (member.id !== ctx.memberId) member.connState = 'idle';
      });
      state.peer = null;
      // A room can outlive the TURN credentials it started with.
      await loadIceServers();
      if (state.room !== ctx || ctx.leaving) return;
      if (!await makeRoomPeer(ctx)) return;
    } else if (state.peer.disconnected) {
      // Signalling only: the id and any live media survive.
      try { state.peer.reconnect(); } catch {}
    }
    if (state.room !== ctx || ctx.leaving) return;
    connectRoomWs(ctx, {
      type: 'room_reconnect',
      code: ctx.code,
      memberId: ctx.memberId,
      reconnectToken: ctx.reconnectToken,
      peerId: ctx.peerId,
    });
  } catch {
    if (state.room === ctx) scheduleRoomReconnect(ctx);
  }
}

function failRoom(ctx, message) {
  if (state.room !== ctx) return;
  const code = ctx.code;
  resetToHome();
  if (code) els.roomInput.value = code; // one tap to try again
  if (message) showError(els.homeError, message);
}

const ROOM_ERROR_TEXT = {
  room_not_found: '房间不存在，或已经结束。请核对房间码。',
  room_full: '房间已满，最多 4 人。请稍后再试。',
  request_timeout: '房主没有及时批准，这次申请已超时。可以重新加入。',
  reconnect_failed: '房间连接已断开，未能恢复。请重新加入。',
  invalid_request: '这个请求无效，或已经处理过了。',
  rate_limited: '操作太频繁了，请稍等一会儿再试。',
  server_full: '现在房间太多了，请稍后再试。',
  too_many_requests: '等待加入的人太多，请稍后再试。',
  room_ended: '房间已经结束了。',
};

function handleRoomMessage(ctx, msg) {
  switch (msg.type) {
    case 'room_joined': {
      if (!msg.memberId || !Array.isArray(msg.members)) {
        failRoom(ctx, '房间连接出现问题，请重新加入。');
        return;
      }
      if (typeof msg.code === 'string' && msg.code) ctx.code = msg.code.toUpperCase();
      ctx.memberId = msg.memberId;
      if (msg.reconnectToken) ctx.reconnectToken = msg.reconnectToken;
      ctx.hostId = msg.hostId || ctx.hostId;
      ctx.maxMembers = roomMaxMembers(msg.maxMembers);
      ctx.phase = 'joined';
      ctx.joinedOnce = true;
      ctx.micAllowed = true;
      ctx.disconnectedAt = 0;
      ctx.reconnectAttempt = 0;
      if (ctx.reconnectTimer) { clearTimeout(ctx.reconnectTimer); ctx.reconnectTimer = null; }
      clearError(els.roomError);
      const dialIds = Array.isArray(msg.dialMemberIds) ? msg.dialMemberIds : [];
      applyRoomRoster(ctx, msg.members, dialIds);
      applyLocalAudioState(); // approved at last, mute still respected
      // Before dialling: a call held while we were reconnecting may
      // be the very connection we were about to place ourselves.
      settlePendingIncoming(ctx);
      renderRoom(ctx);
      // A connection that survived a socket drop is left alone;
      // dialRoomMember skips anyone we already have media with.
      dialIds.forEach((id) => {
        const member = ctx.members.get(id);
        if (member) dialRoomMember(ctx, member);
      });
      break;
    }
    case 'room_waiting':
      if (typeof msg.code === 'string' && msg.code) ctx.code = msg.code.toUpperCase();
      ctx.phase = 'waiting';
      ctx.micAllowed = false;
      applyLocalAudioState();
      renderRoom(ctx);
      break;
    case 'room_roster':
      if (!ctx.joinedOnce || !Array.isArray(msg.members)) return;
      ctx.hostId = msg.hostId || ctx.hostId;
      ctx.maxMembers = roomMaxMembers(msg.maxMembers);
      // Nobody is dialled from a roster: a newcomer or a returning
      // member dials us, which is the whole anti-glare arrangement.
      applyRoomRoster(ctx, msg.members, []);
      settlePendingIncoming(ctx);
      renderRoom(ctx);
      break;
    case 'room_requests':
      // Stored even before a roster makes us host, so a host transfer
      // can never swallow the pending list. Only the host sees it.
      ctx.requests = (Array.isArray(msg.requests) ? msg.requests : [])
        .filter((r) => r && typeof r.id === 'string' && r.id)
        .map((r) => ({ id: r.id, nickname: String(r.nickname || '朋友') }));
      renderRoom(ctx);
      break;
    case 'room_rejected':
      failRoom(ctx, typeof msg.message === 'string' && msg.message
        ? msg.message
        : '房主拒绝了这次加入。');
      break;
    case 'room_error': {
      const text = ROOM_ERROR_TEXT[msg.code]
        || (typeof msg.message === 'string' && msg.message)
        || '房间出现问题，请稍后重试。';
      if (!ctx.joinedOnce || ctx.phase === 'reconnecting') {
        // Any error answering a reconnect -- failed, rate limited,
        // invalid -- leaves this socket open and idle with no seat
        // coming: the grace is 20 seconds and the rate-limit window
        // is ten minutes, so retrying cannot change the answer.
        // Showing it and staying would strand the room reconnecting
        // forever, kept alive by its own ping.
        failRoom(ctx, text);
      } else {
        // E.g. approving into a room that just filled: worth saying,
        // not worth throwing the host out of their own room. The
        // re-render also re-enables the request buttons.
        showError(els.roomError, text);
        renderRoom(ctx);
      }
      break;
    }
    case 'pong':
    default:
      break;
  }
}

function roomMaxMembers(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 2 && n <= 4 ? n : 4;
}

function ensureMemberAudio(member) {
  if (member.audio) return member.audio;
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.setAttribute('playsinline', '');
  els.roomAudioContainer.appendChild(audio);
  member.audio = audio;
  return audio;
}

function clearMemberRetry(member) {
  if (member.retryTimer) { clearTimeout(member.retryTimer); member.retryTimer = null; }
}

// Closes the media connection only; the member, their audio element
// and any pending retry stay.
function closeRoomConnection(member) {
  if (member.connectTimer) { clearTimeout(member.connectTimer); member.connectTimer = null; }
  if (member.iceTimer) { clearTimeout(member.iceTimer); member.iceTimer = null; }
  const call = member.call;
  member.call = null; // its close handler now sees it is stale
  member.streamReceived = false;
  if (member.audio) member.audio.srcObject = null;
  if (call) { try { call.close(); } catch {} }
}

function removeRoomMember(ctx, member) {
  clearMemberRetry(member);
  closeRoomConnection(member);
  if (member.audio) { member.audio.remove(); member.audio = null; }
  ctx.members.delete(member.id);
}

function applyRoomRoster(ctx, list, dialIds) {
  let entries = list
    .filter((m) => m && typeof m.id === 'string' && m.id)
    .map((m) => ({
      id: m.id,
      nickname: String(m.nickname || '朋友'),
      peerId: typeof m.peerId === 'string' ? m.peerId : '',
      connected: Boolean(m.connected),
    }));
  if (entries.length > ctx.maxMembers) {
    // The server enforces four; never let a bad roster talk us into
    // a fourth media connection.
    const self = entries.filter((m) => m.id === ctx.memberId);
    entries = [...self, ...entries.filter((m) => m.id !== ctx.memberId)].slice(0, ctx.maxMembers);
  }
  const seen = new Set(entries.map((m) => m.id));

  entries.forEach((entry) => {
    let member = ctx.members.get(entry.id);
    if (!member) {
      member = {
        ...entry,
        connState: 'idle', // idle | connecting | connected | retrying | interrupted | failed
        call: null,
        audio: null,
        dialer: false,
        retries: 0,
        streamReceived: false,
        connectTimer: null,
        retryTimer: null,
        iceTimer: null,
      };
      ctx.members.set(entry.id, member);
      if (entry.id !== ctx.memberId) ensureMemberAudio(member);
      return;
    }
    const wasConnected = member.connected;
    member.nickname = entry.nickname;
    member.connected = entry.connected;
    if (entry.peerId && member.peerId && entry.peerId !== member.peerId) {
      // They came back on a rebuilt Peer: media to the old id is
      // void, and they are the one who redials.
      clearMemberRetry(member);
      closeRoomConnection(member);
      member.peerId = entry.peerId;
      member.dialer = false;
      member.retries = 0;
      member.connState = 'idle';
    } else if (entry.peerId) {
      member.peerId = entry.peerId;
    }
    if (wasConnected !== member.connected && entry.id !== ctx.memberId) {
      // Seat dropped or reclaimed. Either way our retries stop: a
      // returning member dials us, so retrying too would be glare.
      // Live media is kept — a socket drop does not end WebRTC.
      member.dialer = false;
      clearMemberRetry(member);
      if (!member.call) member.connState = 'idle';
    }
  });

  [...ctx.members.values()].forEach((member) => {
    if (!seen.has(member.id)) removeRoomMember(ctx, member);
  });

  if (ctx.memberId && !ctx.members.has(ctx.memberId)) {
    ctx.members.set(ctx.memberId, {
      id: ctx.memberId, nickname: ctx.nickname, peerId: ctx.peerId, connected: true,
      connState: 'idle', call: null, audio: null, dialer: false, retries: 0,
      streamReceived: false, connectTimer: null, retryTimer: null, iceTimer: null,
    });
  }

  dialIds.forEach((id) => {
    const member = ctx.members.get(id);
    if (member && id !== ctx.memberId) {
      member.dialer = true;
      if (!member.call) member.retries = 0;
    }
  });
}

function roomConnectionCount(ctx) {
  return [...ctx.members.values()].filter((m) => m.call).length;
}

function dialRoomMember(ctx, member) {
  if (state.room !== ctx || ctx.phase !== 'joined' || !ctx.micAllowed) return;
  if (member.id === ctx.memberId || member.call || !member.connected || !member.peerId) return;
  if (roomConnectionCount(ctx) >= ctx.maxMembers - 1) return;
  clearMemberRetry(member);
  if (!state.peer || state.peer.destroyed || state.peer.disconnected || !state.localStream) {
    scheduleRoomRetry(ctx, member);
    renderRoom(ctx);
    return;
  }
  const call = state.peer.call(member.peerId, state.localStream);
  if (!call) {
    scheduleRoomRetry(ctx, member);
    renderRoom(ctx);
    return;
  }
  member.call = call;
  member.connState = 'connecting';
  bindRoomCall(ctx, member, call);
  renderRoom(ctx);
}

function refuseRoomCall(call) {
  try { call.close(); } catch {}
}

function clearPendingIncoming(ctx) {
  ctx.pendingIncoming.forEach((entry) => {
    clearTimeout(entry.timer);
    refuseRoomCall(entry.call);
  });
  ctx.pendingIncoming = [];
}

function answerRoomCall(ctx, member, call) {
  // An interrupted connection being redialled: PeerJS close() tells
  // the other side nothing, so their retry can easily arrive while
  // our half still looks merely interrupted. The new call is the
  // live one; refusing it would waste the dialer's 12-second connect
  // timeout before they try again.
  if (member.call) closeRoomConnection(member);
  // They dialled, so they own any retry from here; cancelling ours
  // is what stops a pending redial becoming a second connection.
  clearMemberRetry(member);
  member.dialer = false;
  member.retries = 0;
  member.call = call;
  member.connState = 'connecting';
  bindRoomCall(ctx, member, call);
  call.answer(state.localStream);
  applyLocalAudioState();
  renderRoom(ctx);
}

// True when the roster now explains this call, whether it was
// answered or refused as a duplicate; false while it does not.
function settleRoomCall(ctx, call) {
  const member = [...ctx.members.values()].find((m) => m.id !== ctx.memberId && m.peerId === call.peer);
  if (!member || !member.connected) return false;
  if ((member.call && member.connState !== 'interrupted')
    || (!member.call && roomConnectionCount(ctx) >= ctx.maxMembers - 1)) {
    refuseRoomCall(call);
    return true;
  }
  answerRoomCall(ctx, member, call);
  return true;
}

function settlePendingIncoming(ctx) {
  if (state.room !== ctx || !ctx.micAllowed) return;
  [...ctx.pendingIncoming].forEach((entry) => {
    if (!settleRoomCall(ctx, entry.call)) return;
    clearTimeout(entry.timer);
    ctx.pendingIncoming = ctx.pendingIncoming.filter((e) => e !== entry);
  });
}

function handleRoomIncomingCall(ctx, call) {
  // Preparing or waiting for approval: nobody gets media, full stop.
  if (state.room !== ctx || !ctx.micAllowed || !ctx.joinedOnce) { refuseRoomCall(call); return; }
  if (settleRoomCall(ctx, call)) return;
  // A peer id the roster does not name (or names as dropped). The
  // server sends the roster before telling a newcomer or a returning
  // member to dial, but delivery across sockets is not ordered, so
  // their call can still beat our roster -- and PeerJS never tells a
  // refused dialer, who would only retry after a 12-second timeout.
  // Hold it unanswered for a few seconds instead: no media either
  // way, and an unanswered PeerJS call has not even created its
  // RTCPeerConnection. At most three, one per peer id, and knowing a
  // 128-bit peer id at all means having been in the room.
  if (ctx.pendingIncoming.length >= ctx.maxMembers - 1
    || ctx.pendingIncoming.some((e) => e.call.peer === call.peer)) {
    refuseRoomCall(call);
    return;
  }
  const entry = { call, timer: null };
  entry.timer = setTimeout(() => {
    ctx.pendingIncoming = ctx.pendingIncoming.filter((e) => e !== entry);
    refuseRoomCall(call);
  }, ROOM_INCOMING_HOLD_MS);
  ctx.pendingIncoming.push(entry);
}

function scheduleRoomRetry(ctx, member) {
  clearMemberRetry(member);
  if (!member.dialer || !member.connected || ctx.phase !== 'joined'
    || member.retries >= ROOM_RETRY_DELAYS_MS.length) {
    member.connState = member.connected ? 'failed' : 'idle';
    return;
  }
  const delay = ROOM_RETRY_DELAYS_MS[member.retries];
  member.retries += 1;
  member.connState = 'retrying';
  member.retryTimer = setTimeout(() => {
    member.retryTimer = null;
    dialRoomMember(ctx, member);
  }, delay);
}

// One member's connection died. Only that member is touched, and
// only the designated dialer tries again, a bounded number of times.
function dropRoomConnection(ctx, member, call, mayRetry) {
  if (state.room !== ctx || member.call !== call) return;
  closeRoomConnection(member);
  if (mayRetry) scheduleRoomRetry(ctx, member);
  else member.connState = member.connected ? 'failed' : 'idle';
  renderRoom(ctx);
}

function bindRoomCall(ctx, member, call) {
  const live = () => state.room === ctx && member.call === call;
  const pc = call.peerConnection;
  if (pc) {
    pc.addEventListener('iceconnectionstatechange', () => {
      if (!live()) return;
      const s = pc.iceConnectionState;
      if (s === 'connected' || s === 'completed') {
        if (member.iceTimer) { clearTimeout(member.iceTimer); member.iceTimer = null; }
        member.retries = 0;
        member.connState = 'connected';
        clearError(els.roomError);
        renderRoom(ctx);
      } else if (s === 'disconnected') {
        member.connState = 'interrupted';
        renderRoom(ctx);
        if (!member.iceTimer) {
          member.iceTimer = setTimeout(() => {
            member.iceTimer = null;
            if (live() && pc.iceConnectionState === 'disconnected') {
              dropRoomConnection(ctx, member, call, true);
            }
          }, ROOM_ICE_GRACE_MS);
        }
      } else if (s === 'failed' || s === 'closed') {
        dropRoomConnection(ctx, member, call, true);
      }
    });
  }

  // An unanswered PeerJS call never tells the dialer it was refused
  // (a roster that had not landed yet, say), so no stream in time
  // counts as a failure and the dialer's bounded retry covers it.
  member.connectTimer = setTimeout(() => {
    member.connectTimer = null;
    if (live() && !member.streamReceived) dropRoomConnection(ctx, member, call, true);
  }, ROOM_CONNECT_TIMEOUT_MS);

  call.on('stream', (remoteStream) => {
    if (!live()) return;
    member.streamReceived = true;
    if (member.connectTimer) { clearTimeout(member.connectTimer); member.connectTimer = null; }
    const audio = ensureMemberAudio(member);
    audio.srcObject = remoteStream;
    const playing = audio.play();
    if (playing && playing.catch) {
      playing.catch(() => {
        if (state.room === ctx) showError(els.roomError, '已连接。若听不到声音，请点一下页面任意位置。');
      });
    }
    if (!pc || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
      member.retries = 0;
      member.connState = 'connected';
    }
    renderRoom(ctx);
  });

  call.on('close', () => dropRoomConnection(ctx, member, call, true));
  call.on('error', () => dropRoomConnection(ctx, member, call, true));
}

function updateRoomPower(ctx) {
  const active = [...ctx.members.values()].some((m) => m.call);
  if (active === ctx.powerActive) return;
  ctx.powerActive = active;
  if (active) {
    requestWakeLock();
    enableMediaSession();
    startCallService();
  } else {
    releaseWakeLock();
    disableMediaSession();
    stopCallService();
  }
}

function roomMemberStatus(ctx, member) {
  if (member.id === ctx.memberId) {
    return ctx.phase === 'reconnecting' ? ['正在重连…', ''] : ['已加入', 'is-connected'];
  }
  if (!member.connected) return ['断线重连中', ''];
  switch (member.connState) {
    case 'connected': return ['已连接', 'is-connected'];
    case 'connecting': return ['正在连接…', ''];
    case 'retrying': return ['连接失败，正在重试…', ''];
    case 'interrupted': return ['连接中断…', ''];
    case 'failed': return ['连接失败', 'is-failed'];
    default: return ['等待连接…', ''];
  }
}

function renderRoom(ctx) {
  if (state.room !== ctx) return;
  if (ctx.code) {
    state.roomCode = ctx.code;
    els.roomCode.textContent = ctx.code;
    els.copyBtn.hidden = false;
  }

  // Requests: host only, one row each, nickname as text.
  const isHost = Boolean(ctx.memberId) && ctx.memberId === ctx.hostId;
  els.roomRequests.hidden = !(isHost && ctx.requests.length > 0);
  els.roomRequestsList.replaceChildren();
  if (isHost) {
    ctx.requests.forEach((request) => {
      const item = document.createElement('li');
      item.className = 'room-request-item';
      const name = document.createElement('p');
      name.className = 'room-request-name';
      name.textContent = request.nickname;
      const actions = document.createElement('div');
      actions.className = 'room-request-actions';
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'btn btn-primary';
      approve.textContent = '批准';
      approve.setAttribute('aria-label', `批准${request.nickname}加入`);
      const reject = document.createElement('button');
      reject.type = 'button';
      reject.className = 'btn btn-secondary';
      reject.textContent = '拒绝';
      reject.setAttribute('aria-label', `拒绝${request.nickname}加入`);
      const decide = (type) => {
        if (!sendRoomWs(ctx, { type, requestId: request.id })) return;
        // The server's next room_requests settles the list; until
        // then neither button can fire twice.
        approve.disabled = true;
        reject.disabled = true;
      };
      approve.addEventListener('click', () => decide('room_approve'));
      reject.addEventListener('click', () => decide('room_reject'));
      actions.append(approve, reject);
      item.append(name, actions);
      els.roomRequestsList.appendChild(item);
    });
  }

  // Roster. Nothing is shown before we are in: a waiting guest does
  // not get to see who is inside.
  els.roomMembersBlock.hidden = !ctx.joinedOnce;
  els.roomMembersCount.textContent = `${ctx.members.size}/${ctx.maxMembers}`;
  els.roomMembersList.replaceChildren();
  [...ctx.members.values()]
    .sort((a, b) => Number(b.id === ctx.hostId) - Number(a.id === ctx.hostId))
    .forEach((member) => {
      const item = document.createElement('li');
      item.className = 'room-member-item';
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = initialOf(member.nickname);
      const info = document.createElement('div');
      info.className = 'room-member-info';
      const name = document.createElement('p');
      name.className = 'room-member-name';
      name.textContent = member.nickname;
      const tags = [
        member.id === ctx.hostId ? '房主' : '',
        member.id === ctx.memberId ? '你' : '',
      ].filter(Boolean);
      if (tags.length > 0) {
        const tag = document.createElement('span');
        tag.className = 'room-member-tags';
        tag.textContent = `（${tags.join(' · ')}）`;
        name.appendChild(tag);
      }
      const [statusText, statusKind] = roomMemberStatus(ctx, member);
      const status = document.createElement('p');
      status.className = `room-member-status${statusKind ? ` ${statusKind}` : ''}`;
      status.textContent = statusText;
      info.append(name, status);
      item.append(avatar, info);
      els.roomMembersList.appendChild(item);
    });

  if (ctx.phase === 'preparing') {
    setStatus('正在连接…', 'waiting');
    els.roomHint.textContent = '正在连接房间…';
  } else if (ctx.phase === 'waiting') {
    setStatus('等待房主批准', 'waiting');
    els.roomHint.textContent = '申请已发送。批准前你的麦克风不会打开，也听不到房间里的声音。';
  } else if (ctx.phase === 'reconnecting') {
    setStatus('正在重连…', 'waiting');
    els.roomHint.textContent = '房间连接断开，正在尝试恢复…已建立的语音可能继续。';
  } else {
    const others = [...ctx.members.values()].filter((m) => m.id !== ctx.memberId);
    const live = others.filter((m) => m.connState === 'connected').length;
    const failed = others.filter((m) => m.connected && m.connState === 'failed').length;
    if (others.length === 0) {
      setStatus('等待朋友加入', 'waiting');
      els.roomHint.textContent = '把房间码发给朋友，最多 4 人。朋友申请后由房主批准。';
    } else if (live > 0) {
      setStatus('已连接', 'connected');
      els.roomHint.textContent = failed > 0
        ? `正在通话中 · 有 ${failed} 条连接失败，见成员名单`
        : '正在通话中';
    } else if (others.some((m) => m.connected)) {
      setStatus(failed === others.filter((m) => m.connected).length ? '连接失败' : '正在连接…',
        failed === others.filter((m) => m.connected).length ? 'error' : 'waiting');
      els.roomHint.textContent = failed > 0
        ? '有连接未能建立，见成员名单。可以离开后重新加入。'
        : '正在建立语音通道…';
    } else {
      setStatus('等待朋友重连', 'waiting');
      els.roomHint.textContent = '朋友的连接断开了，正在等他们回来…';
    }
  }
  updateRoomPower(ctx);
}

function stopLocalMedia() {
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
}

function closeCall() {
  clearTimeout(state.connectTimer);
  if (state.contactTimer) { clearTimeout(state.contactTimer); state.contactTimer = null; }
  if (state.peerReconnectTimer) { clearTimeout(state.peerReconnectTimer); state.peerReconnectTimer = null; }
  releaseWakeLock();
  disableMediaSession();
  stopCallService();
  // Drop both contexts before closing anything, so close handlers
  // can tell this was our own cleanup and do not report a call a
  // second time, retry a member, or reconnect a room we just left.
  const room = state.room;
  state.room = null;
  state.contactCall = null;
  state.mode = null;
  state.roomCode = '';
  if (room) {
    room.leaving = true;
    clearRoomSocketTimers(room);
    if (room.reconnectTimer) { clearTimeout(room.reconnectTimer); room.reconnectTimer = null; }
    clearPendingIncoming(room);
    [...room.members.values()].forEach((member) => removeRoomMember(room, member));
    room.requests = [];
    const socket = room.ws;
    room.ws = null;
    if (socket) { try { socket.close(); } catch {} }
  }
  hideRoomPanels();
  if (state.call) {
    const call = state.call;
    state.call = null;
    try { call.close(); } catch {}
  }
  if (state.peer) {
    try { state.peer.destroy(); } catch {}
    state.peer = null;
  }
  els.remoteAudio.srcObject = null;
  stopLocalMedia();
}

function resetToHome() {
  closeCall();
  state.muted = false;
  els.muteBtn.setAttribute('aria-pressed', 'false');
  els.muteBtn.querySelector('.ctl-label').textContent = '静音';
  els.hangupLabel.textContent = '挂断';
  els.room.hidden = true;
  els.home.hidden = false;
  els.roomInput.value = '';
  setStatus('准备中', '');
  els.roomHint.textContent = '正在等待对方加入…';
  clearError(els.roomError);
  if (location.search || location.hash) history.replaceState(null, '', location.pathname);
  renderContactList();
}

function toggleMute() {
  if (!state.localStream) return;
  state.muted = !state.muted;
  applyLocalAudioState();
  els.muteBtn.setAttribute('aria-pressed', String(state.muted));
  els.muteBtn.querySelector('.ctl-label').textContent = state.muted ? '取消静音' : '静音';
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    helper.remove();
    return copied;
  }
}

async function copyInvite() {
  const url = `${location.origin}${location.pathname}#room=${state.roomCode}`;
  if (await copyText(url)) {
    els.copyBtn.textContent = '已复制';
  } else {
    showError(els.roomError, `复制失败，请手动发送房间码：${state.roomCode}`);
  }
  setTimeout(() => { els.copyBtn.textContent = '复制邀请链接'; }, 1800);
}

/* ------------------------------------------------------------------ */
/* Contacts: identity, HTTP API, rendering, invites                    */
/* ------------------------------------------------------------------ */

function loadIdentity() {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (data && typeof data.id === 'string' && data.id
      && typeof data.secret === 'string' && data.secret
      && typeof data.nickname === 'string' && data.nickname) {
      return { id: data.id, secret: data.secret, nickname: data.nickname };
    }
  } catch {}
  return null;
}

function saveIdentity() {
  try {
    if (state.identity) localStorage.setItem(IDENTITY_KEY, JSON.stringify(state.identity));
    else localStorage.removeItem(IDENTITY_KEY);
  } catch {}
}

const API_ERROR_TEXT = {
  invalid_nickname: '昵称不能为空，也不要太长。',
  nickname_required: '请先填一个昵称。',
  nickname_too_long: '昵称太长了，请短一点。',
  invite_invalid: '邀请链接已过期、已被使用，或无效。请让朋友重新发一个。',
  invalid_invite: '邀请链接已过期、已被使用，或无效。请让朋友重新发一个。',
  invite_not_found: '邀请链接已过期、已被使用，或无效。请让朋友重新发一个。',
  invite_expired: '这个邀请已经过期了。请让朋友重新发一个。',
  expired_invite: '这个邀请已经过期了。请让朋友重新发一个。',
  invite_used: '这个邀请已经用过了。请让朋友重新发一个。',
  invite_already_used: '这个邀请已经用过了。请让朋友重新发一个。',
  self_invite: '这是你自己的邀请链接，发给朋友打开才行。',
  cannot_invite_self: '这是你自己的邀请链接，发给朋友打开才行。',
  already_contacts: '你们已经是联系人了。',
  already_contact: '你们已经是联系人了。',
  contact_not_found: '这个联系人不存在了。',
  not_contact: '你们还不是联系人。',
  rate_limited: '操作太频繁了，请稍等一会儿再试。',
  too_many_requests: '操作太频繁了，请稍等一会儿再试。',
  too_many_contacts: '联系人太多了，暂时加不了新的。',
  contact_limit: '联系人太多了，暂时加不了新的。',
};

function apiErrorMessage(code, message, status) {
  if (status === 401) return '本机身份已失效，已清除。请重新设置昵称。';
  if (code && API_ERROR_TEXT[code]) return API_ERROR_TEXT[code];
  if (message) return message;
  if (status === 429) return '操作太频繁了，请稍等一会儿再试。';
  if (status >= 500) return '服务器暂时不可用，请稍后重试。';
  return '操作失败，请稍后重试。';
}

async function apiRequest(path, options = {}) {
  const { method = 'GET', body, auth = true } = options;
  const identity = auth ? state.identity : null;
  if (auth && !identity) {
    const err = new Error('请先设置昵称。');
    err.code = 'not_registered';
    err.status = 0;
    throw err;
  }
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (identity) {
    headers['X-Voice-Id'] = identity.id;
    headers.Authorization = `Bearer ${identity.secret}`;
  }
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
  } catch {
    const err = new Error('网络连接失败，请检查网络后重试。');
    err.code = 'network';
    err.status = 0;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const code = data && typeof data.error === 'string' ? data.error : '';
    const err = new Error(apiErrorMessage(code, data && data.message, res.status));
    err.code = code;
    err.status = res.status;
    // Only a real 401 for the identity we sent clears it — never a
    // network blip, and never in a retry loop: after this the setup
    // form is showing and nothing re-sends the dead credentials.
    if (res.status === 401 && identity && state.identity && state.identity.id === identity.id) {
      invalidateIdentity();
    }
    throw err;
  }
  return data || {};
}

function invalidateIdentity() {
  state.identity = null;
  state.contacts = [];
  saveIdentity();
  stopContactsWs();
  clearIncomingContact();
  els.invitePanel.hidden = true;
  state.invitePreview = null;
  renderContacts();
  setContactsError(state.pendingInviteToken
    ? '本机身份已失效，已清除。重新设置昵称后会继续处理这个邀请。'
    : '本机身份已失效，已清除。请重新设置昵称。');
  // A voice channel that is already up is left alone; a contact call
  // still being signalled has nothing left to signal with.
  if (state.contactCall && !state.call) finishContactCall(null);
}

function normalizeContacts(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((c) => c && typeof c.id === 'string' && c.id && typeof c.nickname === 'string')
    .map((c) => ({ id: c.id, nickname: c.nickname, online: Boolean(c.online) }));
}

async function refreshMe() {
  const data = await apiRequest('/api/contacts/me');
  if (!state.identity) return data;
  if (typeof data.nickname === 'string' && data.nickname) {
    state.identity.nickname = data.nickname;
    saveIdentity();
  }
  state.contacts = normalizeContacts(data.contacts);
  renderContacts();
  return data;
}

function initialOf(nickname) {
  return Array.from(String(nickname || '').trim())[0] || '?';
}

function renderWsStatus() {
  els.presenceStatus.hidden = !state.identity;
  if (!state.identity) return;
  const view = {
    connected: ['已在线', 'connected'],
    connecting: ['连接中…', 'waiting'],
    'taken-over': ['其他窗口已接管', 'ended'],
    offline: ['已断线', 'error'],
  }[state.wsState] || ['已断线', 'error'];
  els.presenceText.textContent = view[0];
  els.presenceDot.className = `dot is-${view[1]}`;
  els.reconnectBtn.hidden = state.wsState === 'connected' || state.wsState === 'connecting';
}

function renderContacts() {
  els.contactSetup.hidden = Boolean(state.identity);
  els.contactMain.hidden = !state.identity;
  if (state.identity) {
    els.myNickname.textContent = state.identity.nickname;
    els.myAvatar.textContent = initialOf(state.identity.nickname);
  }
  renderWsStatus();
  renderContactList();
  syncRoomNicknameInput();
}

function renderContactList() {
  const busy = Boolean(state.mode || state.incomingContact);
  const sorted = [...state.contacts].sort((a, b) => (
    Number(b.online) - Number(a.online) || a.nickname.localeCompare(b.nickname, 'zh-Hans-CN')
  ));
  els.contactsList.replaceChildren();
  els.contactsEmpty.hidden = sorted.length > 0;

  sorted.forEach((contact) => {
    const item = document.createElement('li');
    item.className = 'contact-item';

    const avatarWrap = document.createElement('span');
    avatarWrap.className = 'avatar-wrap';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = initialOf(contact.nickname);
    const dot = document.createElement('span');
    dot.className = `presence-dot${contact.online ? ' is-online' : ''}`;
    dot.setAttribute('aria-hidden', 'true');
    avatarWrap.append(avatar, dot);

    const info = document.createElement('div');
    info.className = 'contact-info';
    const name = document.createElement('p');
    name.className = 'contact-name';
    name.textContent = contact.nickname;
    const status = document.createElement('p');
    status.className = 'contact-status';
    status.textContent = contact.online ? '在线' : '离线';
    info.append(name, status);

    const callBtn = document.createElement('button');
    callBtn.type = 'button';
    callBtn.className = 'btn btn-call';
    callBtn.textContent = '呼叫';
    callBtn.disabled = !contact.online || state.wsState !== 'connected' || busy;
    callBtn.setAttribute('aria-label', contact.online ? `呼叫${contact.nickname}` : `${contact.nickname}离线`);
    callBtn.addEventListener('click', () => startContactCall(contact));

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-delete';
    deleteBtn.textContent = '×';
    deleteBtn.disabled = busy;
    deleteBtn.setAttribute('aria-label', `删除联系人${contact.nickname}`);
    deleteBtn.addEventListener('click', () => deleteContact(contact));

    item.append(avatarWrap, info, callBtn, deleteBtn);
    els.contactsList.appendChild(item);
  });
}

async function deleteContact(contact) {
  if (state.mode || state.incomingContact) return;
  if (!window.confirm(`删除联系人“${contact.nickname}”？对方那边也会移除，之后要重新邀请才能再打。`)) return;
  try {
    await apiRequest(`/api/contacts/${encodeURIComponent(contact.id)}`, { method: 'DELETE' });
    state.contacts = state.contacts.filter((c) => c.id !== contact.id);
    renderContactList();
    setContactsNotice(`已删除联系人“${contact.nickname}”。`);
  } catch (err) {
    if (state.identity) setContactsError(errorMessage(err));
  }
}

function cleanNickname(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

async function registerIdentity(event) {
  event.preventDefault();
  if (state.identity) return;
  const nickname = cleanNickname(els.nicknameInput.value);
  if (!nickname) {
    setContactsError('请先填一个昵称。');
    els.nicknameInput.focus();
    return;
  }
  els.nicknameSubmit.disabled = true;
  els.nicknameSubmit.textContent = '正在设置…';
  try {
    const data = await apiRequest('/api/contacts/register', {
      method: 'POST', body: { nickname }, auth: false,
    });
    if (!data.id || !data.secret) throw new Error('服务器没有返回身份，请稍后重试。');
    state.identity = { id: data.id, secret: data.secret, nickname: data.nickname || nickname };
    state.contacts = [];
    state.wsTakenOver = false;
    state.wsReconnectAttempt = 0;
    saveIdentity();
    renderContacts();
    setContactsNotice(state.pendingInviteToken ? '昵称设好了，正在处理邀请…' : '昵称设好了。邀请朋友后就能直接呼叫。');
    connectContactsWs();
    if (state.pendingInviteToken) previewInvite();
  } catch (err) {
    setContactsError(errorMessage(err));
  } finally {
    els.nicknameSubmit.disabled = false;
    els.nicknameSubmit.textContent = '开始使用';
  }
}

async function renameIdentity(event) {
  event.preventDefault();
  if (!state.identity) return;
  const nickname = cleanNickname(els.renameInput.value);
  if (!nickname) {
    setContactsError('昵称不能为空。');
    return;
  }
  els.renameSubmit.disabled = true;
  try {
    const data = await apiRequest('/api/contacts/me', { method: 'PATCH', body: { nickname } });
    if (!state.identity) return;
    state.identity.nickname = (data && data.nickname) || nickname;
    saveIdentity();
    els.renameForm.hidden = true;
    renderContacts();
    setContactsNotice('昵称已更新，朋友那边会看到新昵称。');
  } catch (err) {
    if (state.identity) setContactsError(errorMessage(err));
  } finally {
    els.renameSubmit.disabled = false;
  }
}

async function createInvite() {
  if (!state.identity || els.inviteBtn.disabled) return;
  els.inviteBtn.disabled = true;
  els.inviteBtn.textContent = '正在生成…';
  try {
    const data = await apiRequest('/api/contacts/invites', { method: 'POST' });
    if (!data.token) throw new Error('服务器没有返回邀请链接，请稍后重试。');
    const url = `${location.origin}${location.pathname}#invite=${encodeURIComponent(data.token)}`;
    els.inviteLink.value = url;
    els.inviteResult.hidden = false;
    const expiresValue = typeof data.expiresAt === 'string' && /^\d+$/.test(data.expiresAt)
      ? Number(data.expiresAt) : data.expiresAt;
    const expires = expiresValue
      ? new Date(typeof expiresValue === 'number' && expiresValue < 1e11 ? expiresValue * 1000 : expiresValue)
      : null;
    if (expires && !Number.isNaN(expires.getTime())) {
      els.inviteExpiry.textContent = `这条链接 24 小时内只能使用一次，有效至 ${expires.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}。`;
      els.inviteExpiry.hidden = false;
    } else {
      els.inviteExpiry.hidden = true;
    }

    let shared = false;
    if (navigator.share) {
      try {
        await navigator.share({
          title: '轻声',
          text: '我在「轻声」等你，打开链接设个昵称，我们就能直接语音通话。链接 24 小时内只能使用一次。',
          url,
        });
        shared = true;
      } catch {
        // Cancelled or refused: fall through to copying, so the
        // one-time link is never lost.
      }
    }
    if (shared) {
      setContactsNotice('邀请链接已生成，24 小时内只能使用一次。');
    } else if (await copyText(url)) {
      setContactsNotice('邀请链接已复制，可以发到微信。24 小时内只能使用一次。');
    } else {
      setContactsNotice('邀请链接已生成，请手动复制下方链接。24 小时内只能使用一次。');
      els.inviteLink.focus();
      els.inviteLink.select();
    }
  } catch (err) {
    if (state.identity) setContactsError(errorMessage(err));
  } finally {
    els.inviteBtn.disabled = false;
    els.inviteBtn.textContent = '邀请朋友';
  }
}

function inviteErrorMessage(err) {
  if (err && (err.status === 400 || err.status === 404 || err.status === 409 || err.status === 410)
    && !/self|already/.test(err.code || '')) {
    return API_ERROR_TEXT[err.code] || '邀请链接已过期、已被使用，或无效。请让朋友重新发一个。';
  }
  return errorMessage(err);
}

function discardInvite() {
  state.pendingInviteToken = '';
  state.invitePreview = null;
  els.invitePanel.hidden = true;
}

async function previewInvite() {
  const token = state.pendingInviteToken;
  if (!token || !state.identity || state.inviteBusy) return;
  state.inviteBusy = true;
  els.invitePanel.hidden = false;
  els.invitePanelText.textContent = '正在检查邀请…';
  els.inviteAcceptBtn.disabled = true;
  try {
    const data = await apiRequest('/api/contacts/invites/preview', { method: 'POST', body: { token } });
    if (state.pendingInviteToken !== token) return;
    state.invitePreview = data;
    els.invitePanelText.textContent = `${data.nickname || '朋友'} 邀请你成为联系人。添加后，你们打开轻声就能直接呼叫对方。`;
    els.inviteAcceptBtn.textContent = '添加联系人';
  } catch (err) {
    if (!state.identity || state.pendingInviteToken !== token) return;
    if (err.status >= 400 && err.status < 500) {
      discardInvite();
      setContactsError(inviteErrorMessage(err));
    } else {
      state.invitePreview = null;
      els.invitePanelText.textContent = '暂时无法检查这个邀请，请检查网络后重试。';
      els.inviteAcceptBtn.textContent = '重试';
    }
  } finally {
    state.inviteBusy = false;
    els.inviteAcceptBtn.disabled = false;
  }
}

async function acceptInvite() {
  const token = state.pendingInviteToken;
  if (!token || !state.identity || state.inviteBusy) return;
  if (!state.invitePreview) {
    previewInvite();
    return;
  }
  const nickname = state.invitePreview.nickname || '朋友';
  state.inviteBusy = true;
  els.inviteAcceptBtn.disabled = true;
  try {
    await apiRequest('/api/contacts/invites/accept', { method: 'POST', body: { token } });
    discardInvite();
    setContactsNotice(`已添加联系人“${nickname}”。对方在线时点「呼叫」就行。`);
    // The server also pushes the new list over the socket; refreshing
    // covers the case where the socket is still reconnecting.
    try { await refreshMe(); } catch {}
  } catch (err) {
    if (!state.identity) return;
    if (err.status >= 400 && err.status < 500) {
      discardInvite();
      setContactsError(inviteErrorMessage(err));
      // "Already contacts" still means the list should show them.
      try { await refreshMe(); } catch {}
    } else {
      setContactsError('暂时添加不上，请检查网络后再点一次。');
    }
  } finally {
    state.inviteBusy = false;
    els.inviteAcceptBtn.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Contacts WebSocket: presence, ping, backoff, takeover              */
/* ------------------------------------------------------------------ */

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {}
  }
  return false;
}

function clearWsTimers() {
  if (state.wsPingTimer) { clearInterval(state.wsPingTimer); state.wsPingTimer = null; }
  if (state.wsReconnectTimer) { clearTimeout(state.wsReconnectTimer); state.wsReconnectTimer = null; }
}

function stopContactsWs() {
  clearWsTimers();
  state.wsConnecting = false;
  state.wsTakenOver = false;
  state.wsReconnectAttempt = 0;
  state.wsState = 'offline';
  const socket = state.ws;
  state.ws = null; // its close handler now sees it is stale and bows out
  if (socket) { try { socket.close(); } catch {} }
}

function scheduleWsReconnect() {
  if (!state.identity || state.wsTakenOver || state.wsReconnectTimer) return;
  state.wsState = 'offline';
  renderWsStatus();
  renderContactList();
  const delay = Math.min(30000, 1000 * 2 ** state.wsReconnectAttempt) + Math.floor(Math.random() * 250);
  state.wsReconnectAttempt += 1;
  state.wsReconnectTimer = setTimeout(() => {
    state.wsReconnectTimer = null;
    connectContactsWs();
  }, delay);
}

async function connectContactsWs() {
  if (!state.identity || state.wsTakenOver || state.wsConnecting) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  if (state.wsReconnectTimer) { clearTimeout(state.wsReconnectTimer); state.wsReconnectTimer = null; }
  state.wsConnecting = true;
  state.wsState = 'connecting';
  renderWsStatus();
  const identityId = state.identity.id;

  let ticket = '';
  try {
    const data = await apiRequest('/api/contacts/ws-ticket', { method: 'POST' });
    ticket = data.ticket || '';
    if (!ticket) throw new Error('no ticket');
  } catch {
    state.wsConnecting = false;
    // A 401 already cleared the identity; anything else backs off.
    if (state.identity && state.identity.id === identityId) scheduleWsReconnect();
    return;
  }
  if (!state.identity || state.identity.id !== identityId || state.wsTakenOver) {
    state.wsConnecting = false;
    return;
  }

  let socket;
  try {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${location.host}/api/contacts/ws`);
  } catch {
    state.wsConnecting = false;
    scheduleWsReconnect();
    return;
  }
  state.ws = socket;

  socket.addEventListener('open', () => {
    if (state.ws !== socket) { try { socket.close(); } catch {} return; }
    state.wsConnecting = false;
    try { socket.send(JSON.stringify({ type: 'auth', ticket })); } catch {}
    if (state.wsPingTimer) clearInterval(state.wsPingTimer);
    state.wsPingTimer = setInterval(() => {
      if (state.ws === socket) sendWs({ type: 'ping' });
    }, WS_PING_MS);
  });

  socket.addEventListener('message', (event) => {
    if (state.ws !== socket) return;
    let msg = null;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && typeof msg.type === 'string') handleWsMessage(msg);
  });

  socket.addEventListener('close', (event) => {
    if (state.ws !== socket) return;
    state.ws = null;
    state.wsConnecting = false;
    if (state.wsPingTimer) { clearInterval(state.wsPingTimer); state.wsPingTimer = null; }
    if (!state.identity) return;

    if (event.code === 4001) {
      // Same identity connected elsewhere. Do not fight it for the
      // connection; refocusing this page (or the button) reclaims it.
      state.wsTakenOver = true;
      state.wsState = 'taken-over';
      const callMessage = handleContactsDisconnect(true);
      setContactsError(`${callMessage ? `${callMessage} ` : ''}已在其他窗口打开轻声，这个窗口已停止自动连接。点「重新连接」或重新聚焦这个页面即可接管。`);
      renderWsStatus();
      renderContactList();
      return;
    }
    state.wsState = 'offline';
    const callMessage = handleContactsDisconnect(false);
    if (callMessage) setContactsError(callMessage);
    scheduleWsReconnect();
  });

  socket.addEventListener('error', () => {}); // close always follows
}

function checkContactsConnection(options = {}) {
  if (!state.identity) return;
  if (state.wsTakenOver) {
    if (!options.reclaim) return;
    state.wsTakenOver = false;
    state.wsReconnectAttempt = 0;
    clearError(els.contactsError);
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWs({ type: 'ping' });
    return;
  }
  if (state.wsConnecting || (state.ws && state.ws.readyState === WebSocket.CONNECTING)) return;
  state.wsReconnectAttempt = 0;
  connectContactsWs();
}

// Returns a message for the home view if a not-yet-established call
// had to be dropped. A voice channel that is already up does not need
// this socket, so it is kept and presence reconnects underneath it.
function handleContactsDisconnect(takenOver) {
  if (state.incomingContact) {
    clearIncomingContact();
    return takenOver ? '其他窗口已接管，来电已取消。' : '连接断开，来电已取消。';
  }
  const ctx = state.contactCall;
  if (!ctx) return '';
  if (state.call) {
    showError(els.roomError, takenOver
      ? '联系人连接已在其他窗口接管，当前语音不受影响。'
      : '联系人连接已断开，当前语音不受影响，正在重连…');
    return '';
  }
  if (ctx.requestSent || ctx.acceptSent) {
    // Signalling was mid-flight: an accept or cancel could have been
    // lost, so neither side can trust this call any more. Calls still
    // being prepared (microphone prompt up, nothing sent) are left to
    // finish; they re-check the socket before sending anything.
    finishContactCall(null);
    return takenOver ? '其他窗口已接管，未建立的通话已取消。' : '连接断开，通话未建立，请重试。';
  }
  return '';
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case 'ready': {
      state.wsState = 'connected';
      state.wsReconnectAttempt = 0;
      if (state.identity && msg.me && typeof msg.me.nickname === 'string' && msg.me.nickname) {
        state.identity.nickname = msg.me.nickname;
        saveIdentity();
      }
      state.contacts = normalizeContacts(msg.contacts);
      if (state.call) clearError(els.roomError);
      if (/正在自动重连|停止自动连接/.test(els.contactsError.textContent)) clearError(els.contactsError);
      renderContacts();
      break;
    }
    case 'contacts':
      state.contacts = normalizeContacts(msg.contacts);
      renderContactList();
      break;
    case 'presence': {
      const contact = state.contacts.find((c) => c.id === msg.id);
      if (contact) {
        contact.online = Boolean(msg.online);
        renderContactList();
      }
      break;
    }
    case 'pong':
      break;
    case 'incoming_call':
      handleIncomingContactCall(msg);
      break;
    case 'call_ringing':
      handleCallRinging(msg);
      break;
    case 'call_accepted':
      handleCallAccepted(msg);
      break;
    case 'call_rejected':
    case 'call_cancelled':
    case 'call_canceled':
    case 'call_timeout':
    case 'call_ended':
      handleRemoteCallEnd(msg);
      break;
    case 'call_error':
      handleCallError(msg);
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Contact calls                                                       */
/*                                                                     */
/* Caller: preparing -> ringing (request sent, callId may still be     */
/*   unknown) -> connecting (accepted, Peer call placed) -> active    */
/* Callee: incomingContact -> accepting -> connecting (accept sent,    */
/*   waiting for the expected Peer id) -> active                       */
/* Any terminal event goes through finishContactCall, which tears      */
/* down media, Peer and timers and lands back on the home view.        */
/* ------------------------------------------------------------------ */

function finishContactCall(message, kind) {
  resetToHome();
  if (message) {
    if (kind === 'error') setContactsError(message);
    else setContactsNotice(message);
  }
}

function clearIncomingContact() {
  state.incomingContact = null;
  els.contactIncoming.hidden = true;
  els.contactAcceptBtn.disabled = false;
  els.contactRejectBtn.disabled = false;
  renderContactList();
}

function startContactSafetyTimer(ctx, ms, onTimeout) {
  if (state.contactTimer) clearTimeout(state.contactTimer);
  state.contactTimer = setTimeout(() => {
    state.contactTimer = null;
    if (state.contactCall === ctx) onTimeout();
  }, ms);
}

// Tells the server we are leaving, in the vocabulary of the current
// stage: a caller who was never accepted cancels, a callee who never
// sent the accept rejects, everyone else ends.
function notifyContactCallExit(ctx) {
  if (!ctx) return;
  if (ctx.callId) {
    if (ctx.role === 'caller' && !ctx.accepted) sendWs({ type: 'call_cancel', callId: ctx.callId });
    else if (ctx.role === 'callee' && !ctx.acceptSent) sendWs({ type: 'call_reject', callId: ctx.callId });
    else sendWs({ type: 'call_end', callId: ctx.callId });
  } else if (ctx.requestSent) {
    // Cancelled before call_ringing named the call. Remember it so the
    // ringing message, when it lands, is cancelled on the spot instead
    // of leaving the other phone ringing at nobody.
    state.pendingCancels.push({ to: ctx.userId, expiresAt: Date.now() + 60000 });
  }
}

// Microphone, fresh ICE credentials and a random Peer, in that order,
// only ever after a tap. Returns false if the call was abandoned
// (hangup, disconnect, remote cancel) while we were waiting, having
// already disposed of whatever it had acquired.
async function prepareContactPeer(ctx, onPeerCall) {
  const stream = await getMicrophone();
  if (state.contactCall !== ctx) {
    stream.getTracks().forEach((track) => track.stop());
    return false;
  }
  setLocalStream(stream);
  await loadIceServers();
  if (state.contactCall !== ctx) return false;
  ctx.localPeerId = randomPeerId();
  const peer = await createPeer(ctx.localPeerId);
  if (state.contactCall !== ctx) {
    try { peer.destroy(); } catch {}
    return false;
  }
  state.peer = peer;
  bindPeerEvents(peer);
  peer.on('call', onPeerCall);
  return true;
}

async function startContactCall(contact) {
  if (state.mode || state.incomingContact) return;
  if (state.wsState !== 'connected') {
    setContactsError('联系人连接还没就绪，正在重连，请稍后再试。');
    checkContactsConnection();
    return;
  }
  if (!contact.online) {
    setContactsError(`${contact.nickname} 当前离线，对方打开轻声后才能呼叫。`);
    return;
  }

  const ctx = {
    role: 'caller', stage: 'preparing', callId: null,
    userId: contact.id, nickname: contact.nickname,
    localPeerId: '', remotePeerId: '',
    micEnabled: false, requestSent: false, acceptSent: false, accepted: false,
  };
  state.mode = 'contact';
  state.contactCall = ctx;
  setContactsNotice('');
  showContactCall(ctx);
  setStatus('正在准备…', 'waiting');
  els.roomHint.textContent = '正在打开麦克风…对方接听前听不到你。';

  try {
    // The caller places the Peer call, so no inbound Peer call is
    // ever legitimate on this id.
    const ready = await prepareContactPeer(ctx, (call) => { try { call.close(); } catch {} });
    if (!ready || state.contactCall !== ctx) return;
    if (!sendWs({ type: 'call_request', to: ctx.userId, peerId: ctx.localPeerId })) {
      throw new Error('联系人连接已断开，请重试。');
    }
    ctx.requestSent = true;
    ctx.stage = 'ringing';
    setStatus(`正在呼叫 ${ctx.nickname}`, 'waiting');
    els.roomHint.textContent = '等待对方接听…对方接听前听不到你的麦克风。';
    updateHangupLabel();
    // The server times ringing out long before this; this only covers
    // a signalling message that never arrives at all.
    startContactSafetyTimer(ctx, 120000, () => {
      if (ctx.accepted) return;
      notifyContactCallExit(ctx);
      finishContactCall('对方没有接听，请稍后再试。', 'error');
    });
  } catch (err) {
    if (state.contactCall === ctx) finishContactCall(errorMessage(err), 'error');
  }
}

function handleCallRinging(msg) {
  const now = Date.now();
  state.pendingCancels = state.pendingCancels.filter((p) => p.expiresAt > now);
  const cancelledAt = state.pendingCancels.findIndex((p) => p.to === msg.to);
  if (cancelledAt >= 0) {
    state.pendingCancels.splice(cancelledAt, 1);
    if (msg.callId) sendWs({ type: 'call_cancel', callId: msg.callId });
    return;
  }
  const ctx = state.contactCall;
  if (!ctx || ctx.role !== 'caller' || ctx.callId) return;
  if (msg.to && msg.to !== ctx.userId) return;
  ctx.callId = msg.callId || null;
  ctx.stage = 'ringing';
}

function handleCallAccepted(msg) {
  const ctx = state.contactCall;
  if (!ctx) {
    // Accepted after we already gave up (cancel raced the accept).
    if (msg.callId) sendWs({ type: 'call_end', callId: msg.callId });
    return;
  }
  if (ctx.role !== 'caller' || ctx.accepted) return;
  if (ctx.callId && msg.callId && ctx.callId !== msg.callId) return;
  ctx.callId = msg.callId || ctx.callId;
  ctx.accepted = true;
  ctx.stage = 'connecting';
  ctx.remotePeerId = msg.peerId || '';
  if (state.contactTimer) { clearTimeout(state.contactTimer); state.contactTimer = null; }
  ctx.micEnabled = true;
  applyLocalAudioState();
  updateHangupLabel();

  if (!state.peer || !state.localStream || !ctx.remotePeerId) {
    if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
    finishContactCall('语音通道未能建立，请重试。', 'error');
    return;
  }
  // No second confirmation: the callee already tapped accept, and we
  // already tapped call. Place the Peer call straight away.
  const call = state.peer.call(ctx.remotePeerId, state.localStream);
  if (!call) {
    if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
    finishContactCall('语音通道未能建立，请重试。', 'error');
    return;
  }
  state.call = call;
  bindCall(call);
  startConnectTimer();
  setStatus('正在连接…', 'waiting');
  els.roomHint.textContent = '对方已接听，正在建立语音通道…';
}

function handleIncomingContactCall(msg) {
  if (!msg.callId || !msg.from || typeof msg.from.id !== 'string' || !msg.peerId) return;
  if ((state.contactCall && state.contactCall.callId === msg.callId)
    || (state.incomingContact && state.incomingContact.callId === msg.callId)) return;
  if (state.mode || state.incomingContact) {
    // In a room, in a call, or already ringing: the server should
    // have said busy, but never leave a caller ringing at a panel
    // that will never be shown.
    sendWs({ type: 'call_reject', callId: msg.callId });
    return;
  }
  state.incomingContact = {
    callId: msg.callId,
    from: { id: msg.from.id, nickname: String(msg.from.nickname || '联系人') },
    peerId: msg.peerId,
  };
  els.contactIncomingName.textContent = state.incomingContact.from.nickname;
  els.contactAcceptBtn.disabled = false;
  els.contactRejectBtn.disabled = false;
  els.contactIncoming.hidden = false;
  setContactsNotice('');
  renderContactList();
  els.contactIncoming.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  try { els.contactAcceptBtn.focus({ preventScroll: true }); } catch { els.contactAcceptBtn.focus(); }
}

async function acceptContactCall() {
  const incoming = state.incomingContact;
  if (!incoming || state.mode) return;
  els.contactAcceptBtn.disabled = true;
  els.contactRejectBtn.disabled = true;
  state.incomingContact = null;
  els.contactIncoming.hidden = true;

  const ctx = {
    role: 'callee', stage: 'accepting', callId: incoming.callId,
    userId: incoming.from.id, nickname: incoming.from.nickname,
    localPeerId: '', remotePeerId: incoming.peerId,
    micEnabled: false, requestSent: false, acceptSent: false, accepted: false,
  };
  state.mode = 'contact';
  state.contactCall = ctx;
  showContactCall(ctx);
  setStatus('正在接听…', 'waiting');
  els.roomHint.textContent = '正在打开麦克风…';

  try {
    // The expected caller Peer id arrived with incoming_call, so the
    // handler can be armed before the accept is sent: whenever the
    // call lands, only that id is answered and everything else is
    // closed. The user already tapped accept once — no second prompt.
    const ready = await prepareContactPeer(ctx, (call) => {
      if (state.contactCall !== ctx || call.peer !== ctx.remotePeerId || state.call) {
        try { call.close(); } catch {}
        return;
      }
      if (state.contactTimer) { clearTimeout(state.contactTimer); state.contactTimer = null; }
      state.call = call;
      ctx.stage = 'connecting';
      call.answer(state.localStream);
      applyLocalAudioState();
      bindCall(call);
      startConnectTimer();
      setStatus('正在连接…', 'waiting');
      els.roomHint.textContent = '正在建立语音通道…';
    });
    if (!ready || state.contactCall !== ctx) return;
    ctx.micEnabled = true;
    applyLocalAudioState();
    ctx.stage = 'connecting';
    if (!sendWs({ type: 'call_accept', callId: ctx.callId, peerId: ctx.localPeerId })) {
      throw new Error('联系人连接已断开，通话未建立。');
    }
    ctx.acceptSent = true;
    ctx.accepted = true;
    setStatus('正在连接…', 'waiting');
    els.roomHint.textContent = '已接听，正在建立语音通道…';
    startContactSafetyTimer(ctx, 60000, () => {
      if (state.call) return;
      if (ctx.callId) sendWs({ type: 'call_end', callId: ctx.callId });
      finishContactCall('语音通道未能建立，请让对方重新呼叫。', 'error');
    });
  } catch (err) {
    if (state.contactCall !== ctx) return;
    // Microphone refused, Peer unreachable, socket gone: tell the
    // caller now instead of leaving them ringing until timeout.
    notifyContactCallExit(ctx);
    finishContactCall(errorMessage(err), 'error');
  }
}

function rejectContactCall() {
  const incoming = state.incomingContact;
  if (!incoming) return;
  sendWs({ type: 'call_reject', callId: incoming.callId });
  clearIncomingContact();
  setContactsNotice('已拒绝这次呼叫。');
}

function handleRemoteCallEnd(msg) {
  const messages = {
    call_rejected: '对方拒绝了呼叫。',
    call_cancelled: '对方已取消呼叫。',
    call_canceled: '对方已取消呼叫。',
    call_timeout: '对方没有接听，请稍后再试。',
    call_ended: '对方已挂断。',
  };
  if (state.incomingContact && state.incomingContact.callId === msg.callId) {
    clearIncomingContact();
    setContactsNotice(msg.type === 'call_timeout' ? '来电已超时。' : (messages[msg.type] || '来电已取消。'));
    return;
  }
  const ctx = state.contactCall;
  if (!ctx) return;
  if (ctx.callId && msg.callId && ctx.callId !== msg.callId) return;
  if (!ctx.callId && !ctx.requestSent) return;
  finishContactCall(messages[msg.type] || '通话已结束。',
    msg.type === 'call_ended' ? 'notice' : 'error');
}

const CALL_ERROR_TEXT = {
  offline: '对方当前离线，对方打开轻声后才能呼叫。',
  contact_offline: '对方当前离线，对方打开轻声后才能呼叫。',
  user_offline: '对方当前离线，对方打开轻声后才能呼叫。',
  busy: '对方正在通话中，请稍后再试。',
  contact_busy: '对方正在通话中，请稍后再试。',
  user_busy: '对方正在通话中，请稍后再试。',
  already_in_call: '正在通话中，请先结束当前通话。',
  not_contact: '你们还不是联系人，请重新邀请。',
  contact_not_found: '这个联系人不存在了，请重新邀请。',
  call_not_found: '这通呼叫已经结束了。',
  invalid_call: '这通呼叫已经结束了。',
  call_expired: '这通呼叫已经超时了。',
  rate_limited: '呼叫太频繁了，请稍等一会儿再试。',
};

function handleCallError(msg) {
  const text = CALL_ERROR_TEXT[msg.code] || msg.message || '呼叫失败，请稍后重试。';
  if (state.incomingContact && msg.callId && state.incomingContact.callId === msg.callId) {
    clearIncomingContact();
    setContactsError(text);
    return;
  }
  const ctx = state.contactCall;
  if (!ctx) return; // e.g. our own call_end arriving after the call died
  if (msg.callId && ctx.callId && msg.callId !== ctx.callId) return;
  if (state.call) {
    // Voice is already flowing peer to peer; a signalling complaint
    // is not a reason to drop it.
    showError(els.roomError, text);
    return;
  }
  if (ctx.requestSent || ctx.acceptSent || (msg.callId && msg.callId === ctx.callId)) {
    finishContactCall(text, 'error');
  }
}

function hangup() {
  const ctx = state.contactCall;
  if (ctx) {
    const wasRinging = ctx.role === 'caller' && !ctx.accepted;
    notifyContactCallExit(ctx);
    finishContactCall(wasRinging ? '已取消呼叫。' : '通话已结束。');
    return;
  }
  if (state.room) {
    // Tell the room now rather than leaving the seat to time out:
    // the others see us go, and the host passes on straight away.
    sendRoomWs(state.room, { type: 'room_leave' });
  }
  resetToHome();
}

/* ------------------------------------------------------------------ */
/* Wiring and startup                                                  */
/* ------------------------------------------------------------------ */

async function initializeContacts() {
  renderContacts();
  if (!state.identity) {
    if (state.pendingInviteToken) {
      setContactsNotice('你收到一个联系人邀请。先设置昵称，接着就能确认添加。');
      els.nicknameInput.focus();
    }
    return;
  }
  try {
    await refreshMe();
  } catch {
    if (!state.identity) return; // 401: setup form is already showing
    // Offline or server trouble: keep the identity, the socket's
    // backoff keeps trying and ready will fill the list in.
    setContactsError('暂时连不上服务器，正在自动重连…');
  }
  connectContactsWs();
  if (state.pendingInviteToken) previewInvite();
}

function bindUi() {
  els.create.addEventListener('click', createRoom);
  els.joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    joinRoom(els.roomInput.value);
  });
  els.muteBtn.addEventListener('click', toggleMute);
  els.hangupBtn.addEventListener('click', hangup);
  els.copyBtn.addEventListener('click', copyInvite);
  els.roomNickname.addEventListener('input', () => { els.roomNickname.dataset.edited = '1'; });
  syncRoomNicknameInput();

  els.nicknameForm.addEventListener('submit', registerIdentity);
  els.renameBtn.addEventListener('click', () => {
    if (!state.identity) return;
    els.renameInput.value = state.identity.nickname;
    els.renameForm.hidden = false;
    els.renameInput.focus();
    els.renameInput.select();
  });
  els.renameCancel.addEventListener('click', () => { els.renameForm.hidden = true; });
  els.renameForm.addEventListener('submit', renameIdentity);
  els.inviteBtn.addEventListener('click', createInvite);
  els.copyInviteBtn.addEventListener('click', async () => {
    if (await copyText(els.inviteLink.value)) {
      setContactsNotice('邀请链接已复制，可以发到微信。24 小时内只能使用一次。');
    } else {
      els.inviteLink.focus();
      els.inviteLink.select();
    }
  });
  els.inviteAcceptBtn.addEventListener('click', acceptInvite);
  els.inviteCancelBtn.addEventListener('click', () => {
    discardInvite();
    setContactsNotice('已取消这个邀请。');
  });
  els.contactAcceptBtn.addEventListener('click', acceptContactCall);
  els.contactRejectBtn.addEventListener('click', rejectContactCall);
  els.reconnectBtn.addEventListener('click', () => checkContactsConnection({ reclaim: true }));

  // Invites and room codes live in the fragment, which is not sent to
  // the server. Old ?room= links still work, and either form is
  // removed from the address bar as soon as it has been read — an
  // invite token must not sit in history, screenshots or shares.
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ''));
  const fromFragment = fragment.get('room');
  const fromQuery = new URLSearchParams(location.search).get('room');
  state.pendingInviteToken = fragment.get('invite') || '';
  const fromUrl = fromFragment || fromQuery;
  if (fromUrl && /^[A-Za-z0-9]{6}$/.test(fromUrl)) {
    els.roomInput.value = fromUrl.toUpperCase();
    if (!state.pendingInviteToken) els.roomInput.focus();
  }
  if (fromFragment || fromQuery || state.pendingInviteToken) {
    history.replaceState(null, '', location.pathname);
  }

  window.addEventListener('beforeunload', () => {
    if (state.contactCall) notifyContactCallExit(state.contactCall);
    if (state.room) sendRoomWs(state.room, { type: 'room_leave' });
    closeCall();
  });

  // Presence recovery. Nothing here keeps the page alive in the
  // background: if the system reclaims it, reopening restores the
  // identity from localStorage and reconnects. Returning to the page
  // reclaims the connection from another window; merely regaining
  // network does not.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkContactsConnection({ reclaim: true });
    if (state.call || (state.room && roomConnectionCount(state.room) > 0)) requestWakeLock();
    if (state.peer && state.peer.disconnected && !state.peer.destroyed) {
      try { state.peer.reconnect(); } catch {}
    }
    const pc = state.call && state.call.peerConnection;
    if (pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')) {
      try { pc.restartIce(); } catch {}
    }
  });
  window.addEventListener('focus', () => checkContactsConnection({ reclaim: true }));
  window.addEventListener('online', () => checkContactsConnection());
}

state.identity = loadIdentity();
bindUi();
initializeContacts();
