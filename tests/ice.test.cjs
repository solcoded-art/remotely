const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { readIceSettings, iceServers, DEFAULT_TTL } = require('../signaling/ice.cjs');
const { startupMessage } = require('../signaling/startup-error.cjs');

const secret = 'a'.repeat(64);

test('no relay settings → no ICE servers', () => {
  assert.deepEqual(iceServers(readIceSettings({}), 'user_12345'), []);
});

test('TURN credentials follow the coturn REST shared-secret scheme', () => {
  const settings = readIceSettings({ STUN_URL: 'stun:turn.example.com:3478', TURN_URLS: 'turn:turn.example.com:3478?transport=udp, turn:turn.example.com:3478?transport=tcp', TURN_SECRET: secret });
  const now = 1_800_000_000_000;
  const [stun, turn] = iceServers(settings, 'user_12345', now);
  assert.deepEqual(stun, { urls: 'stun:turn.example.com:3478' });
  assert.deepEqual(turn.urls, ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478?transport=tcp']);
  assert.equal(turn.username, `${now / 1000 + DEFAULT_TTL}:user_12345`);
  assert.equal(turn.credential, createHmac('sha1', secret).update(turn.username).digest('base64'));
});

test('credentials outlive long sessions; lifetime is configurable within bounds', () => {
  assert.equal(DEFAULT_TTL, 86400);
  assert.equal(readIceSettings({ TURN_URLS: 'turn:1.2.3.4:3478', TURN_SECRET: secret, TURN_TTL_SECONDS: '7200' }).ttl, 7200);
  for (const bad of ['59', '604801', '1.5', 'soon']) assert.throws(() => readIceSettings({ TURN_URLS: 'turn:1.2.3.4', TURN_SECRET: secret, TURN_TTL_SECONDS: bad }), /TURN_TTL_SECONDS/);
});

test('rejects misconfiguration at startup with fixed messages that never include the secret', () => {
  const cases = [
    [{ STUN_URL: 'https://turn.example.com' }, /STUN_URL/],
    [{ STUN_URL: 'turn:turn.example.com' }, /STUN_URL/],
    [{ TURN_URLS: 'stun:turn.example.com', TURN_SECRET: secret }, /TURN_URLS/],
    [{ TURN_URLS: 'turn:user:pass@turn.example.com', TURN_SECRET: secret }, /TURN_URLS/],
    [{ TURN_URLS: 'turn:turn.example.com' }, /TURN_SECRET must be set/],
    [{ TURN_URLS: 'turn:turn.example.com', TURN_SECRET: 'short-secret' }, /TURN_SECRET must be set/],
    [{ TURN_SECRET: secret }, /TURN_URLS is empty/],
  ];
  for (const [env, pattern] of cases) {
    let error;
    try { readIceSettings(env); } catch (caught) { error = caught; }
    assert.ok(error, JSON.stringify(env));
    assert.match(error.message, pattern);
    assert.equal(error.code, 'ICE_SETTINGS_INVALID');
    assert.match(startupMessage(error), /^Startup failed: /);
    assert.ok(!startupMessage(error).includes(secret));
    assert.ok(!startupMessage(error).includes('short-secret'));
  }
});
