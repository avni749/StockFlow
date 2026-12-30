const crypto = require('crypto');

const VERSION_PREFIX = 'v1';

function getEncryptionKey() {
  const raw = process.env.PAYMENT_SECRETS_KEY;
  if (!raw || typeof raw !== 'string') {
    throw new Error('PAYMENT_SECRETS_KEY is not configured');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('PAYMENT_SECRETS_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}

function encryptSecret(plaintext) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Secret value must be a non-empty string');
  }
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION_PREFIX,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

function decryptSecret(encryptedValue) {
  if (typeof encryptedValue !== 'string') {
    throw new Error('Invalid encrypted secret format');
  }
  const parts = encryptedValue.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('Invalid encrypted secret format');
  }

  const key = getEncryptionKey();
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid encrypted secret metadata');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}

function safeCompareHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const hex64 = /^[0-9a-fA-F]{64}$/;
  if (!hex64.test(a) || !hex64.test(b)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function isPaymentsConfigured(tenant) {
  if (
    !tenant ||
    !tenant.razorpayKeyId ||
    !tenant.razorpayKeySecretEncrypted ||
    !tenant.razorpayWebhookSecretEncrypted
  ) {
    return false;
  }
  try {
    decryptSecret(tenant.razorpayKeySecretEncrypted);
    decryptSecret(tenant.razorpayWebhookSecretEncrypted);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  encryptSecret,
  decryptSecret,
  safeCompareHex,
  isPaymentsConfigured,
};
