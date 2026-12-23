'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildIceServers } = require('../ice');

const NO_FILE = path.join(__dirname, 'no-such-turn-config.json');

test('defaults to Cloudflare STUN only', () => {
  const servers = buildIceServers({ TURN_CONFIG_FILE: NO_FILE });
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0].urls, ['stun:stun.cloudflare.com:3478']);
  assert.ok(!JSON.stringify(servers).toLowerCase().includes('google'));
});

test('frontend fallback is Cloudflare STUN only', () => {
  const fs = require('node:fs');
  for (const rel of ['../../web/app.js', '../../app-voice/www/app.js']) {
    const source = fs.readFileSync(path.join(__dirname, rel), 'utf8');
    assert.ok(source.includes("iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }]"), rel);
    assert.ok(!source.toLowerCase().includes('stun.l.' + 'google'), rel);
    // The only Peer creation path must pass the app ICE config explicitly,
    // never fall back to the PeerJS library defaults.
    assert.equal((source.match(/new Peer\(/g) || []).length, 1, rel);
    assert.ok(source.includes('new Peer(id, peerOptions())'), rel);
    assert.ok(source.includes('config: { iceServers: state.iceServers }'), rel);
  }
});

test('adds a TURN server when TURN_URLS is set', () => {
  const servers = buildIceServers({
    TURN_URLS: 'turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349',
    TURN_USERNAME: 'user',
    TURN_CREDENTIAL: 'secret',
    TURN_CONFIG_FILE: NO_FILE,
  });
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0].urls, ['stun:stun.cloudflare.com:3478']);
  assert.ok(!JSON.stringify(servers).toLowerCase().includes('google'));
  assert.deepEqual(servers[1], {
    urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
    username: 'user',
    credential: 'secret',
  });
});

test('ignores blank TURN entries', () => {
  const servers = buildIceServers({ TURN_URLS: ' , ', TURN_CONFIG_FILE: NO_FILE });
  assert.equal(servers.length, 1);
});


// --- Cloudflare Realtime TURN short-lived credentials (mocked, fake values) ---

const { getIceServers, TURN_CREDENTIAL_TTL_SECONDS } = require('../ice');

const CF_ENV = {
  TURN_KEY_ID: 'fake-key-id',
  TURN_KEY_API_TOKEN: 'fake-key-secret',
  TURN_CONFIG_FILE: NO_FILE,
  // A legacy shared credential is present on purpose: once Cloudflare is
  // configured it must never be served again, even on failure.
  TURN_URLS: 'turn:legacy.example.com:3478',
  TURN_USERNAME: 'legacy-user',
  TURN_CREDENTIAL: 'legacy-secret',
};

function mockFetch(response) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({ url, options });
    if (response instanceof Error) throw response;
    return response;
  };
  return { impl, calls };
}

test('mints a short-lived Cloudflare TURN credential per request', async () => {
  const { impl, calls } = mockFetch({
    ok: true,
    status: 201,
    json: async () => ({
      iceServers: [
        { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
        {
          urls: [
            'turn:turn.cloudflare.com:3478?transport=udp',
            'turns:turn.cloudflare.com:443?transport=tcp',
            'https://unexpected.example.com/',
          ],
          username: 'fake-short-user',
          credential: 'fake-short-credential',
          somethingUnexpected: true,
        },
      ],
    }),
  });

  const servers = await getIceServers(CF_ENV, impl);

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://rtc.live.cloudflare.com/v1/turn/keys/fake-key-id/credentials/generate-ice-servers',
  );
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fake-key-secret');
  assert.deepEqual(JSON.parse(calls[0].options.body), { ttl: TURN_CREDENTIAL_TTL_SECONDS });
  assert.ok(TURN_CREDENTIAL_TTL_SECONDS <= 48 * 60 * 60);
  assert.ok(calls[0].options.signal, 'upstream request must have a timeout signal');

  // Our STUN list first, then only the sanitized TURN entry.
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0].urls, ['stun:stun.cloudflare.com:3478']);
  assert.ok(!JSON.stringify(servers).toLowerCase().includes('google'));
  assert.deepEqual(servers[1], {
    urls: [
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turns:turn.cloudflare.com:443?transport=tcp',
    ],
    username: 'fake-short-user',
    credential: 'fake-short-credential',
  });
  assert.ok(!JSON.stringify(servers).includes('legacy'));
  assert.ok(!JSON.stringify(servers).includes('fake-key-secret'));
});

test('Cloudflare failure degrades to STUN only, never the legacy credential', async () => {
  for (const response of [
    { ok: false, status: 401, json: async () => ({}) },
    { ok: true, status: 201, json: async () => ({ iceServers: 'nope' }) },
    { ok: true, status: 201, json: async () => { throw new Error('bad json'); } },
    new Error('network down'),
  ]) {
    const { impl } = mockFetch(response);
    const servers = await getIceServers(CF_ENV, impl);
    assert.equal(servers.length, 1);
    assert.ok(servers[0].urls.every((url) => url.startsWith('stun:')));
  }
});

test('partial Cloudflare config serves STUN only without calling upstream', async () => {
  const { impl, calls } = mockFetch(new Error('must not be called'));
  const servers = await getIceServers({ TURN_KEY_ID: 'fake-key-id', TURN_CONFIG_FILE: NO_FILE }, impl);
  assert.equal(calls.length, 0);
  assert.equal(servers.length, 1);
});

test('without a Cloudflare key the legacy static config still works', async () => {
  const { impl, calls } = mockFetch(new Error('must not be called'));
  const servers = await getIceServers({
    TURN_URLS: 'turn:legacy.example.com:3478',
    TURN_USERNAME: 'legacy-user',
    TURN_CREDENTIAL: 'legacy-secret',
    TURN_CONFIG_FILE: NO_FILE,
  }, impl);
  assert.equal(calls.length, 0);
  assert.equal(servers.length, 2);
  assert.equal(servers[1].username, 'legacy-user');
});
