'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Cloudflare allows up to 48 hours. Six hours comfortably covers waiting
// for a friend plus a long 1:1 voice call (credentials that expire mid-call
// drop the relay), without leaving a copied credential useful for days.
const TURN_CREDENTIAL_TTL_SECONDS = 6 * 60 * 60;
const CLOUDFLARE_TIMEOUT_MS = 3000;

const STUN_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

function stunServers() {
  return STUN_SERVERS.map((server) => ({ urls: [...server.urls] }));
}

function readTurnConfig(env) {
  const file = env.TURN_CONFIG_FILE || path.join(__dirname, 'turn-config.json');
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Ignore missing/invalid optional TURN config.
  }
  return null;
}

// Legacy static TURN (TURN_URLS/... or turn-config.json). Kept only so an
// existing deployment keeps working until a Cloudflare TURN key is set;
// the shared credential in it is exactly what short-lived credentials
// replace, so it is never used as a fallback once Cloudflare is configured.
function buildIceServers(env = process.env) {
  const servers = stunServers();
  let turnUrls = (env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  let username = env.TURN_USERNAME || '';
  let credential = env.TURN_CREDENTIAL || '';
  if (turnUrls.length === 0) {
    const cfg = readTurnConfig(env);
    if (cfg && Array.isArray(cfg.urls)) {
      turnUrls = cfg.urls;
      username = cfg.username || '';
      credential = cfg.credential || '';
    }
  }
  if (turnUrls.length > 0) {
    servers.push({ urls: turnUrls, username, credential });
  }
  return servers;
}

// Keep only well-formed TURN entries from Cloudflare's response. Our own
// STUN list stays in front, and nothing unexpected in the upstream JSON
// (extra fields, other schemes) is forwarded to browsers.
function turnEntries(data) {
  if (!data || !Array.isArray(data.iceServers)) return [];
  const entries = [];
  for (const server of data.iceServers) {
    if (!server || typeof server !== 'object') continue;
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls])
      .filter((url) => typeof url === 'string' && /^turns?:/i.test(url));
    if (urls.length === 0) continue;
    if (typeof server.username !== 'string' || !server.username) continue;
    if (typeof server.credential !== 'string' || !server.credential) continue;
    entries.push({ urls, username: server.username, credential: server.credential });
  }
  return entries;
}

// Cloudflare Realtime TURN, per the official docs
// (developers.cloudflare.com/realtime/turn/generate-credentials/):
// the server holds a long-lived TURN key (TURN_KEY_ID + its secret in
// TURN_KEY_API_TOKEN) and mints short-lived credentials per user via
// POST https://rtc.live.cloudflare.com/v1/turn/keys/<id>/credentials/generate-ice-servers
// with {"ttl": <seconds>}; a 201 returns { iceServers: [...] }.
// The key itself never reaches a browser, a log line, or this repository.
//
// No caching on purpose: each caller gets their own credential, as the
// docs recommend, and /api/ice is rate limited so the upstream call rate
// stays tiny for a friends-only service. Any failure degrades to STUN
// only -- direct calls still work, and we never silently hand out the
// old shared credential again.
async function getIceServers(env = process.env, fetchImpl = fetch) {
  const keyId = (env.TURN_KEY_ID || '').trim();
  const apiToken = (env.TURN_KEY_API_TOKEN || '').trim();

  if (!keyId && !apiToken) return buildIceServers(env);
  if (!keyId || !apiToken) {
    console.error('[ice] TURN_KEY_ID and TURN_KEY_API_TOKEN must both be set; serving STUN only');
    return stunServers();
  }

  try {
    const response = await fetchImpl(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
        signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      // Status only: never log the response body, key, or credentials.
      console.error(`[ice] Cloudflare TURN credential request failed (${response.status}); serving STUN only`);
      return stunServers();
    }
    const entries = turnEntries(await response.json());
    if (entries.length === 0) {
      console.error('[ice] Cloudflare TURN response had no usable TURN server; serving STUN only');
      return stunServers();
    }
    return [...stunServers(), ...entries];
  } catch (err) {
    console.error(`[ice] Cloudflare TURN credential request error (${(err && err.name) || 'unknown'}); serving STUN only`);
    return stunServers();
  }
}

module.exports = { buildIceServers, getIceServers, TURN_CREDENTIAL_TTL_SECONDS };
