'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clientIp, createRateLimiter, isAllowedOrigin } = require('../security');

function req(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

test('CF-Connecting-IP is trusted only from loopback', () => {
  const headers = { 'cf-connecting-ip': '203.0.113.7' };
  assert.equal(clientIp(req('127.0.0.1', headers)), '203.0.113.7');
  assert.equal(clientIp(req('198.51.100.9', headers)), '198.51.100.9');
  assert.equal(clientIp(req('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip' })), '127.0.0.1');
});

test('origins are limited to production and local development', () => {
  assert.equal(isAllowedOrigin('https://voice.example.com'), true);
  assert.equal(isAllowedOrigin('http://localhost:9000'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:9000'), true);
  assert.equal(isAllowedOrigin('https://example.com'), false);
  assert.equal(isAllowedOrigin('not a url'), false);
  assert.equal(isAllowedOrigin(undefined), true);
});

test('rate limiter allows a window then rejects and resets', () => {
  const allow = createRateLimiter({ windowMs: 1000, max: 2 });
  assert.equal(allow('a', 0), true);
  assert.equal(allow('a', 10), true);
  assert.equal(allow('a', 20), false);
  assert.equal(allow('b', 20), true);
  assert.equal(allow('a', 1000), true);
});
