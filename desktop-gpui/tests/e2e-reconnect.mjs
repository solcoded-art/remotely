// End-to-end reconnect check: a phone session that dies without a clean close
// (the browser is killed, as when a phone loses its network) must not stop the
// Mac from accepting the next connection. Regression test for sessions that
// stayed in "checking" with no remote candidates after a dropped session.
//
//   npm run build && npm run build:driver
//   (cd desktop-gpui && CARGO_TARGET_DIR=target/e2e cargo build --features e2e)
//   node scripts/test-with-postgres.cjs node desktop-gpui/tests/e2e-reconnect.mjs
import { chromium, expect } from '@playwright/test';
import { cleanups, deleteKeychainItem, runCleanups, startMac, startService } from './e2e-common.mjs';

const step = name => console.log(`• ${name}`);

async function phoneSession({ url, mails, email, mac, macName, label }) {
  const server = await chromium.launchServer({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
  cleanups.unshift(() => server.close().catch(() => {}));
  const browser = await chromium.connect(server.wsEndpoint());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phone = await context.newPage();
  failurePage = phone;
  phone.on('pageerror', error => console.log(`  (${label} page error)`, error.message));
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
  const state = await mac.until(s => s.invite && !s.pairing, 'invite link');
  await phone.getByLabel('Pairing link from your Mac').fill(state.invite);
  await phone.getByRole('button', { name: 'Request pairing', exact: true }).click();
  await mac.until(s => s.pairing, 'Mac shows the pairing request');
  mac.send('approve');
  await mac.until(s => !s.pairing, 'pairing done');
  const connect = phone.getByRole('button', { name: `Connect to ${macName}`, exact: true });
  await expect(connect).toBeEnabled({ timeout: 15000 });
  await connect.click();
  await mac.until(s => s.pending, `${label}: approval prompt`);
  mac.send('allow');
  await mac.until(s => s.sessionStatus === 'connected', `${label}: Mac data channel open`, 30000);
  await expect(phone.getByText('Session connected', { exact: true })).toBeAttached({ timeout: 30000 });
  return { browser, phone, server };
}

async function main() {
  const { url, api, mails, account } = await startService();
  const email = `reconnect-${Date.now()}@example.com`;
  const macSession = await account(email);
  const mac = startMac(url, macSession.token);
  let state = await mac.until(s => s.ready && s.deviceId, 'Mac ready');
  cleanups.push(() => deleteKeychainItem(url, macSession.user.id));
  const macId = state.deviceId;
  mac.send('displays');
  state = await mac.until(s => s.displays.length > 0, 'displays listed');
  mac.send(`select ${state.displays[0]}`);
  await mac.until(s => s.setupReady, 'setup ready');
  const macName = (await api('/api/devices', macSession.token)).data.devices.find(d => d.id === macId).name;

  step('first phone connects');
  const first = await phoneSession({ url, mails, email, mac, macName, label: 'first' });

  step('first phone dies without closing (browser killed)');
  first.server.process().kill('SIGKILL');
  await mac.until(s => s.session === null, 'Mac notices the dropped session', 60000);

  for (const label of ['second']) {
    step(`${label} phone connects after the dropped session`);
    const next = await phoneSession({ url, mails, email, mac, macName, label });
    mac.send('end');
    await mac.until(s => s.session === null && s.sessionStatus === 'none', `${label}: session cleared`);
    await next.server.close();
  }

  mac.send('quit'); await mac.exited;
  console.log('E2E RECONNECT PASSED');
}

let failurePage;
try { await main(); }
catch (error) {
  console.error('E2E RECONNECT FAILED:', error.message);
  await failurePage?.screenshot({ path: new URL('../target/e2e/phone-reconnect-failure.png', import.meta.url).pathname }).catch(() => {});
  process.exitCode = 1;
}
finally { await runCleanups(); }
