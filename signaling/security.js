'use strict';

const net = require('node:net');

const PRODUCTION_ORIGIN = 'https://voice.example.com';
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser clients may omit Origin; rate limits still apply.
  if (origin === PRODUCTION_ORIGIN) return true;
  try {
    const url = new URL(origin);
    const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return localHost && ['http:', 'https:', 'capacitor:'].includes(url.protocol);
  } catch {
    return false;
  }
}

// The production process only listens on loopback and is reached through a
// local Cloudflare Tunnel. CF-Connecting-IP is therefore trusted only when
// the TCP peer itself is loopback; a directly connected client cannot use
// that header to choose its rate-limit identity.
function clientIp(req) {
  const remote = (req && req.socket && req.socket.remoteAddress) || '';
  if (LOOPBACK_ADDRESSES.has(remote)) {
    const forwarded = req.headers && req.headers['cf-connecting-ip'];
    const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof value === 'string' && net.isIP(value.trim())) return value.trim();
  }
  return remote || 'unknown';
}

function createRateLimiter({ windowMs, max, maxKeys = 10000 }) {
  const hits = new Map();
  return function allow(key, now = Date.now()) {
    if (hits.size >= maxKeys && !hits.has(key)) {
      for (const [candidate, entry] of hits) {
        if (now - entry.startedAt >= windowMs) hits.delete(candidate);
      }
      if (hits.size >= maxKeys) return false;
    }
    let entry = hits.get(key);
    if (!entry || now - entry.startedAt >= windowMs) {
      entry = { startedAt: now, count: 0 };
      hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

module.exports = { clientIp, createRateLimiter, isAllowedOrigin };
