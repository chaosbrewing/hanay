import assert from 'node:assert/strict';
import { test, expect } from '@playwright/test';

// Exercises the real usePlannerVault hook in a browser (sign-in stubbed, planner API mocked).
const url = (user) => `/tests/e2e/vault-harness.html?user=${user}`;
const text = (page, id) => page.getByTestId(id).innerText();
const KEY_PREFIX = 'hanay.autokey.v1.';
let firstAccount; // { key, payload } captured from the new-account test and reused by later tests

/** Mocks the planner API. `state` controls what GET returns and how PUT answers. */
async function mockApi(page, state) {
  await page.route('**/api/planner/versions**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/planner/state', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { exists: !!state.payload, revision: state.revision, updatedAt: null, payload: state.payload ?? null } });
      return;
    }
    const body = route.request().postDataJSON();
    state.puts.push(body);
    if (state.conflictOnPut) {
      state.conflictOnPut = false;
      state.payload = state.otherPayload; state.revision = 1;
      await route.fulfill({ status: 409, json: { error: 'revision_conflict' } });
      return;
    }
    state.revision += 1; state.payload = body.payload;
    await route.fulfill({ json: { revision: state.revision, updatedAt: new Date().toISOString(), payload: state.payload } });
  });
}
const freshState = (extra = {}) => ({ revision: 0, payload: null, puts: [], ...extra });

test.describe.configure({ mode: 'serial' });

test('a new account opens on its own with a device key, syncs ciphertext only, and Lock survives a reload', async ({ page }) => {
  const state = freshState();
  await mockApi(page, state);
  await page.goto(url('user_new'));

  await expect(page.getByTestId('unlocked')).toHaveText('true', { timeout: 20_000 });
  const key = await text(page, 'device-key');
  expect(key.length).toBeGreaterThanOrEqual(32);
  await expect(page.getByTestId('new-key-notice')).toHaveText('true');
  await expect(page.getByTestId('has-device-key')).toHaveText('true');
  expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('daybook.account-cache.v2:')))).toBe(true);

  await expect.poll(() => state.puts.length, { timeout: 15_000 }).toBeGreaterThan(0);
  assert.ok(!JSON.stringify(state.puts).includes(key), 'the device key must never be sent to the server');
  firstAccount = { key, payload: state.payload };

  await page.getByTestId('lock').click();
  await expect(page.getByTestId('unlocked')).toHaveText('false');
  await page.reload();
  await expect(page.getByTestId('auto-pending')).toHaveText('false', { timeout: 15_000 });
  await page.waitForTimeout(1_500);
  await expect(page.getByTestId('unlocked')).toHaveText('false'); // F3: a reload must not re-open a locked planner
  await page.getByTestId('unlock-device').click();
  await expect(page.getByTestId('unlocked')).toHaveText('true');
});

test('an existing account on a new device is not auto-created; the recovery key opens it', async ({ page }) => {
  assert.ok(firstAccount, 'needs the new-account test');
  await mockApi(page, freshState({ revision: 1, payload: firstAccount.payload }));
  await page.goto(url('user_existing'));
  await page.waitForTimeout(2_000);
  await expect(page.getByTestId('unlocked')).toHaveText('false');
  await expect(page.getByTestId('has-device-key')).toHaveText('false');
  await page.getByTestId('passphrase').fill('wrong passphrase value');
  await page.getByTestId('submit-passphrase').click();
  await expect(page.getByTestId('error')).not.toHaveText('');
  await expect(page.getByTestId('unlocked')).toHaveText('false');
  await page.getByTestId('passphrase').fill(firstAccount.key);
  await page.getByTestId('submit-passphrase').click();
  await expect(page.getByTestId('unlocked')).toHaveText('true', { timeout: 20_000 });
});

test('F4: a stored key that does not match is kept through a silent failure, then removed once a typed key opens the data', async ({ page }) => {
  assert.ok(firstAccount, 'needs the new-account test');
  await page.addInitScript(([prefix]) => {
    if (!localStorage.getItem(`${prefix}user_orphan`)) localStorage.setItem(`${prefix}user_orphan`, 'x'.repeat(44));
  }, [KEY_PREFIX]);
  await mockApi(page, freshState({ revision: 1, payload: firstAccount.payload }));
  await page.goto(url('user_orphan'));
  await page.waitForTimeout(2_500);
  await expect(page.getByTestId('unlocked')).toHaveText('false');
  await expect(page.getByTestId('has-device-key')).toHaveText('true'); // an existing key is never deleted by a failed auto-try
  await page.getByTestId('passphrase').fill(firstAccount.key);
  await page.getByTestId('submit-passphrase').click();
  await expect(page.getByTestId('unlocked')).toHaveText('true', { timeout: 20_000 });
  await expect(page.getByTestId('has-device-key')).toHaveText('false');
});

test('F7: when another device set the account up first, the unmatched key is dropped and the recovery key is requested', async ({ page }) => {
  assert.ok(firstAccount, 'needs the new-account test');
  const state = freshState({ conflictOnPut: true, otherPayload: firstAccount.payload });
  await mockApi(page, state);
  await page.goto(url('user_race'));
  await expect(page.getByTestId('error')).toContainText('already set up on another device', { timeout: 25_000 });
  await expect(page.getByTestId('unlocked')).toHaveText('false');
  await expect(page.getByTestId('has-device-key')).toHaveText('false');
  await page.getByTestId('passphrase').fill(firstAccount.key);
  await page.getByTestId('submit-passphrase').click();
  await expect(page.getByTestId('unlocked')).toHaveText('true', { timeout: 20_000 });
});
