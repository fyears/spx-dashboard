import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  maskApiKeyHint,
  verifyPasswordHash,
} from '../server/accountCrypto.ts';

describe('accountCrypto PBKDF2 + AES-GCM', () => {
  it('hashes and verifies matching password, rejects wrong or malformed hash', async () => {
    const hash = await hashPassword('test-pass-123456', 10_000);
    assert.ok(hash.startsWith('pbkdf2$10000$'));
    assert.equal(await verifyPasswordHash('test-pass-123456', hash), true);
    assert.equal(await verifyPasswordHash('wrong-password', hash), false);
    assert.equal(await verifyPasswordHash('test-pass-123456', 'corrupt-hash'), false);
    assert.equal(await verifyPasswordHash('', hash), false);
  });

  it('encrypts and decrypts secrets round-trip, rejects wrong key and tampering', async () => {
    const master = 'super-secret-master-key-for-tests';
    const plain = 'sk_live_test_roundtrip_token_value';
    const enc = await encryptSecret(plain, master);
    assert.ok(enc.startsWith('v1:'));
    assert.notEqual(enc, plain);
    assert.equal(await decryptSecret(enc, master), plain);
    assert.equal(await decryptSecret(enc, 'different-master-key'), null);

    // Flip last hex character to verify GCM tag integrity failure
    const tampered = enc.slice(0, -1) + (enc.endsWith('0') ? '1' : '0');
    assert.equal(await decryptSecret(tampered, master), null);
    assert.equal(await decryptSecret('', master), null);
  });

  it('masks API keys safely without exposing full secret', () => {
    assert.equal(maskApiKeyHint(null), null);
    assert.equal(maskApiKeyHint(''), null);
    assert.equal(maskApiKeyHint('abcd1234'), 'ab...34');
    assert.equal(maskApiKeyHint('sk_live_dummy_alpha_9999'), 'sk_l...9999');
  });
});
