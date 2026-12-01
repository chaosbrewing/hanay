import assert from 'node:assert/strict';
import test from 'node:test';
import { clearAutoKey, getOrCreateAutoKey, readAutoKey } from './planner-autokey.ts';
import { decryptSnapshot, deriveKey, encryptSnapshot, randomBase64 } from './planner-crypto.ts';

function memoryStorage(options = {}) {
  const map = new Map();
  return {
    map,
    getItem: key => (options.dropWrites ? null : map.get(key) ?? null),
    setItem: (key, value) => { if (!options.dropWrites) map.set(key, value); },
    removeItem: key => map.delete(key),
  };
}

test('a key is created once per account, reused, and kept separate between accounts', () => {
  const storage = memoryStorage();
  const first = getOrCreateAutoKey(storage, 'user_a');
  assert.equal(first.created, true);
  assert.ok(first.key.length >= 32);
  const again = getOrCreateAutoKey(storage, 'user_a');
  assert.deepEqual(again, { key: first.key, created: false });
  assert.notEqual(getOrCreateAutoKey(storage, 'user_b').key, first.key);
  assert.equal(readAutoKey(storage, 'user_c'), null);
});

test('no key is handed out when it cannot be saved, or without an account', () => {
  assert.throws(() => getOrCreateAutoKey(memoryStorage({ dropWrites: true }), 'user_a'));
  assert.throws(() => getOrCreateAutoKey(memoryStorage(), ''));
  assert.equal(readAutoKey(memoryStorage(), ''), null);
});

test('a stored value that is too short is ignored, and clearing removes the key', () => {
  const storage = memoryStorage();
  storage.setItem('hanay.autokey.v1.user_a', 'short');
  assert.equal(readAutoKey(storage, 'user_a'), null);
  const { key } = getOrCreateAutoKey(storage, 'user_b');
  assert.equal(readAutoKey(storage, 'user_b'), key);
  clearAutoKey(storage, 'user_b');
  assert.equal(readAutoKey(storage, 'user_b'), null);
});

test('the generated key works as a passphrase: same envelope, and a different key cannot open it', async () => {
  const storage = memoryStorage();
  const { key: secret } = getOrCreateAutoKey(storage, 'user_a');
  const salt = randomBase64(32);
  const data = { version: 1, tasks: [], notes: [], settings: {} };
  const payload = await encryptSnapshot(data, await deriveKey(secret, salt), salt);
  assert.equal(payload.kdf, 'PBKDF2-SHA256');
  assert.ok(!JSON.stringify(payload).includes(secret));
  await decryptSnapshot(payload, await deriveKey(secret, salt));
  await assert.rejects(decryptSnapshot(payload, await deriveKey(getOrCreateAutoKey(storage, 'user_b').key, salt)));
});
