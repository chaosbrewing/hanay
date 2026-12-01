import { randomBase64 } from './planner-crypto.ts';

/**
 * Device-held encryption key for accounts that never chose a passphrase.
 *
 * The key is random (32 bytes, base64) and is used exactly like a passphrase: it goes through the same
 * PBKDF2 derivation and AES-GCM envelope, so the server still stores ciphertext only and the stored
 * format is unchanged. It lives in this browser's localStorage, per account. Entering it as the
 * passphrase on another device opens the same data.
 */
type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const autoKeyStorageKey = (ownerId: string) => `hanay.autokey.v1.${ownerId}`;

export function readAutoKey(storage: KeyStorage, ownerId: string): string | null {
  if (!ownerId) return null;
  try {
    const value = storage.getItem(autoKeyStorageKey(ownerId));
    return value && value.length >= 32 ? value : null;
  } catch { return null; }
}

/** Returns the stored key, creating and saving one if there is none. Throws if it cannot be saved. */
export function getOrCreateAutoKey(storage: KeyStorage, ownerId: string): { key: string; created: boolean } {
  if (!ownerId) throw new Error('Sign in before setting up encryption.');
  const existing = readAutoKey(storage, ownerId);
  if (existing) return { key: existing, created: false };
  const key = randomBase64(32);
  storage.setItem(autoKeyStorageKey(ownerId), key);
  // Read back: a full or blocked store must not leave us encrypting with a key we cannot recover.
  if (storage.getItem(autoKeyStorageKey(ownerId)) !== key) throw new Error('Browser storage is unavailable.');
  return { key, created: true };
}

export function clearAutoKey(storage: KeyStorage, ownerId: string) {
  try { storage.removeItem(autoKeyStorageKey(ownerId)); } catch { /* nothing to clean up */ }
}
