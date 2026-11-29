// STUN/TURN settings for `/api/ice`. TURN credentials use the TURN REST
// shared-secret scheme that coturn's `use-auth-secret` checks:
// username "<expiry unix seconds>:<user id>", password base64(HMAC-SHA1(secret, username)).
// coturn re-checks the expiry on allocation refreshes, so the lifetime must
// cover the longest session, not just the connection setup.
const { createHmac } = require('node:crypto');

const DEFAULT_TTL = 24 * 60 * 60;
const URL_PATTERN = /^(stun|stuns|turn|turns):[A-Za-z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/;

const invalid = message => Object.assign(new Error(message), { code: 'ICE_SETTINGS_INVALID' });

function list(value) {
  return String(value || '').split(',').map(item => item.trim()).filter(Boolean);
}

/** Validates the environment once at startup; throws a fixed message on bad settings. */
function readIceSettings(env = process.env) {
  const stun = list(env.STUN_URL);
  const turn = list(env.TURN_URLS);
  const secret = env.TURN_SECRET || '';
  for (const url of stun) if (!URL_PATTERN.test(url) || !url.startsWith('stun')) throw invalid('STUN_URL must be stun: or stuns: URLs, e.g. stun:turn.example.com:3478.');
  for (const url of turn) if (!URL_PATTERN.test(url) || !url.startsWith('turn')) throw invalid('TURN_URLS must be comma-separated turn: or turns: URLs, e.g. turn:turn.example.com:3478?transport=udp.');
  if (turn.length && secret.length < 32) throw invalid('TURN_SECRET must be set (at least 32 characters) when TURN_URLS is set.');
  if (!turn.length && secret) throw invalid('TURN_SECRET is set but TURN_URLS is empty.');
  const ttl = env.TURN_TTL_SECONDS === undefined || env.TURN_TTL_SECONDS === '' ? DEFAULT_TTL : Number(env.TURN_TTL_SECONDS);
  if (!Number.isInteger(ttl) || ttl < 600 || ttl > 7 * 24 * 60 * 60) throw invalid('TURN_TTL_SECONDS must be a whole number between 600 and 604800.');
  return { stun, turn, secret, ttl };
}

/** The `iceServers` list for one user. */
function iceServers(settings, userId, now = Date.now()) {
  const result = [];
  if (settings.stun.length) result.push({ urls: settings.stun.length === 1 ? settings.stun[0] : settings.stun });
  if (settings.turn.length) {
    const username = `${Math.floor(now / 1000) + settings.ttl}:${userId}`;
    result.push({ urls: settings.turn, username, credential: createHmac('sha1', settings.secret).update(username).digest('base64') });
  }
  return result;
}

module.exports = { readIceSettings, iceServers, DEFAULT_TTL };
