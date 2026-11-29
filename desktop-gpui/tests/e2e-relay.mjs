// End-to-end TURN relay check: a real coturn (Docker) configured like
// scripts/turn/setup-coturn.sh (use-auth-secret), credentials from the real
// account service's /api/ice, the phone web app in headless Chrome and the GPUI
// Mac app in its e2e build — both forced to relay-only ICE, so the session can
// only work through the relay. Proves the credential scheme, the Mac's TURN
// client (webrtc-rs, UDP) and the browser's, with video and the data channel.
//
//   npm run build && npm run build:driver
//   (cd desktop-gpui && CARGO_TARGET_DIR=target/e2e cargo build --features e2e)
//   node scripts/test-with-postgres.cjs node desktop-gpui/tests/e2e-relay.mjs
//
// Not a cellular, Safari or physical-iPhone test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chromium, expect } from '@playwright/test';
import { cleanups, deleteKeychainItem, runCleanups, startMac, startService } from './e2e-common.mjs';

const step = name => console.log(`• ${name}`);
const IMAGE = 'coturn/coturn:4.6.3';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function startCoturn(secret) {
  step(`coturn relay starts (${IMAGE})`);
  // Only the listening port is published: with both sides relay-only, media flows
  // relay ↔ relay inside the container, which is what the peers' candidates name.
  const id = docker('run', '-d', '--rm', '-p', '127.0.0.1::3478/udp', IMAGE,
    '-n', '--listening-port=3478', '--use-auth-secret', `--static-auth-secret=${secret}`, '--realm=relay.e2e.test',
    '--fingerprint', '--no-cli', '--no-tls', '--no-dtls', '--min-port=49160', '--max-port=49200', '--log-file=stdout', '--verbose');
  cleanups.push(() => docker('rm', '-f', id));
  const port = docker('port', id, '3478/udp').split('\n')[0].split(':').pop();
  return { id, port: Number(port), logs: () => docker('logs', id) };
}

async function main() {
  const secret = randomBytes(32).toString('hex');
  const relay = startCoturn(secret);
  // TCP is listed but not published, so the phone's relay test must report it unreachable.
  process.env.TURN_URLS = `turn:127.0.0.1:${relay.port}?transport=udp,turn:127.0.0.1:${relay.port}?transport=tcp`;
  process.env.TURN_SECRET = secret;
  delete process.env.STUN_URL;

  const { url, api, mails, account } = await startService();
  const email = `relay-${Date.now()}@example.com`;
  const macSession = await account(email);
  const ice = (await api('/api/ice', macSession.token)).data.iceServers;
  assert.equal(ice.length, 1);
  assert.match(ice[0].username, new RegExp(`^\\d+:${macSession.user.id}$`));

  step('Mac app (relay-only) starts and its setup completes');
  const mac = startMac(url, macSession.token, { MAC_REMOTE_E2E_RELAY_ONLY: '1' });
  let state = await mac.until(s => s.ready && s.deviceId, 'Mac ready');
  cleanups.push(() => deleteKeychainItem(url, macSession.user.id));
  const macId = state.deviceId;
  mac.send('displays');
  state = await mac.until(s => s.displays.length > 0, 'displays listed');
  mac.send(`select ${state.displays[0]}`);
  await mac.until(s => s.setupReady, 'setup ready');
  const macName = (await api('/api/devices', macSession.token)).data.devices.find(d => d.id === macId).name;

  step('phone (relay-only) signs in and pairs');
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
  cleanups.unshift(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  // Force relay-only ICE in the page without changing the app.
  await context.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(config = {}) { super({ ...config, iceTransportPolicy: 'relay' }); window.__pc = this; }
    };
  });
  const phone = await context.newPage();
  failurePage = phone;
  phone.on('pageerror', error => console.log('  (phone page error)', error.message));
  await phone.goto(url + '/login');
  await phone.getByLabel('Email address').fill(email);
  const before = mails.length;
  await phone.getByRole('button', { name: 'Send sign-in link', exact: true }).click();
  await expect.poll(() => mails.length).toBeGreaterThan(before);
  await phone.getByRole('button', { name: 'Paste a sign-in link', exact: true }).click();
  await phone.getByLabel('Email sign-in link', { exact: true }).fill(url + '/' + new URL(mails.at(-1).url).hash);
  await phone.getByRole('button', { name: 'Continue with email link', exact: true }).click();
  await expect(phone.getByText(macName, { exact: true }).first()).toBeVisible({ timeout: 15000 });
  mac.send('invite');
  state = await mac.until(s => s.invite, 'invite link');
  await phone.getByLabel('Pairing link from your Mac').fill(state.invite);
  await phone.getByRole('button', { name: 'Request pairing', exact: true }).click();
  await mac.until(s => s.pairing, 'Mac shows the pairing request');
  mac.send('approve');
  await mac.until(s => s.pins.length === 1, 'Mac pins the phone');
  const connect = phone.getByRole('button', { name: `Connect to ${macName}`, exact: true });
  await expect(connect).toBeEnabled({ timeout: 15000 });

  step('Settings → Test relay connection reports each path');
  await phone.getByRole('button', { name: 'Settings', exact: true }).click();
  await phone.getByRole('button', { name: 'Test relay connection', exact: true }).click();
  const report = phone.getByRole('status').filter({ hasText: 'Relay over UDP' });
  await expect(report).toBeVisible({ timeout: 20000 });
  await expect(report.locator('dt:has-text("Relay over UDP") + dd')).toHaveText('Reached');
  await expect(report.locator('dt:has-text("Relay over TCP") + dd')).toHaveText('Not reached');
  await expect(report.locator('dt:has-text("Public address (STUN)") + dd')).toHaveText('Not set up');
  await expect(report).toContainText('This device can use the relay.');
  await report.screenshot({ path: new URL('../target/e2e/phone-relay-test.png', import.meta.url).pathname });
  await phone.keyboard.press('Escape');

  step('session connects through the relay only');
  await connect.click();
  await mac.until(s => s.pending, 'approval prompt');
  mac.send('allow');
  await mac.until(s => s.sessionStatus === 'connected', 'Mac data channel open', 45000);
  await expect(phone.getByText('Session connected', { exact: true })).toBeAttached({ timeout: 45000 });
  const route = await phone.evaluate(async () => {
    const stats = [...(await window.__pc.getStats()).values()];
    const pair = stats.find(s => s.type === 'transport')?.selectedCandidatePairId;
    const selected = stats.find(s => s.id === pair) || stats.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
    const kind = id => stats.find(s => s.id === id)?.candidateType;
    return { local: kind(selected?.localCandidateId), remote: kind(selected?.remoteCandidateId) };
  });
  assert.deepEqual(route, { local: 'relay', remote: 'relay' }, 'selected pair is relay ↔ relay');

  step('H.264 video and the data channel work over the relay');
  await expect.poll(() => phone.locator('video').evaluate(video => `${video.videoWidth}x${video.videoHeight}`), { timeout: 20000 }).toBe('1280x800');
  const decoded = async () => phone.locator('video').evaluate(video => video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0);
  const first = await decoded();
  await expect.poll(decoded, { timeout: 10000 }).toBeGreaterThan(first + 10);
  await expect(phone.getByRole('button', { name: /^Finder/ }).first()).toBeVisible({ timeout: 15000 });
  await expect(phone.getByText('Relayed', { exact: true })).toBeVisible({ timeout: 10000 });

  step('coturn authenticated both devices with the service-issued credentials');
  const logs = relay.logs();
  const allocations = logs.match(/ALLOCATE processed, success/g)?.length ?? 0;
  assert.ok(allocations >= 2, `expected allocations from phone and Mac, saw ${allocations}`);

  mac.send('end');
  await mac.until(s => s.session === null && s.sessionStatus === 'none', 'Mac session cleared');
  mac.send('quit'); await mac.exited;
  console.log('E2E RELAY PASSED');
}

let failurePage;
try { await main(); }
catch (error) {
  console.error('E2E RELAY FAILED:', error.message);
  await failurePage?.screenshot({ path: new URL('../target/e2e/phone-relay-failure.png', import.meta.url).pathname }).catch(() => {});
  process.exitCode = 1;
}
finally { await runCleanups(); }
