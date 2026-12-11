// Optional decryption of Laravel-encrypted Embassy values (org_name, some
// pc_desc, user name/mobile). Embassy uses Laravel's Crypt (AES-256-CBC +
// HMAC-SHA256) with its APP_KEY. If EMBASSY_APP_KEY is set in the bridge
// .env (same value as Embassy's APP_KEY, with or without the "base64:"
// prefix) we can decrypt; otherwise every call returns null and callers fall
// back to plain columns / display names.
//
// Never log the key or decrypted PII.

const crypto = require('crypto');

function keyBytes() {
  let raw = String(process.env.EMBASSY_APP_KEY || '').trim();
  if (!raw) return null;
  if (raw.startsWith('base64:')) raw = raw.slice(7);
  const buf = Buffer.from(raw, 'base64');
  return buf.length === 32 ? buf : null; // AES-256 needs a 32-byte key
}

function isConfigured() {
  return keyBytes() !== null;
}

/** True when a value looks like a Laravel Crypt payload (base64 of {"iv":...}). */
function looksEncrypted(v) {
  return typeof v === 'string' && /^eyJpdiI6/.test(v.trim());
}

// Laravel's encrypt() serialises the value with PHP serialize(); strings come
// back as  s:<len>:"<text>";  — unwrap that. encryptString() stores raw text.
function unserializeString(s) {
  const m = /^s:(\d+):"([\s\S]*)";$/.exec(s);
  return m ? m[2] : s;
}

/**
 * Decrypt a Laravel Crypt payload. Returns the plain string, or null when the
 * key is missing, the MAC does not match, or the payload is malformed.
 */
function decrypt(payload) {
  const key = keyBytes();
  if (!key || !looksEncrypted(payload)) return null;
  try {
    const json = JSON.parse(Buffer.from(String(payload).trim(), 'base64').toString('utf8'));
    if (!json || !json.iv || !json.value || !json.mac) return null;
    const mac = crypto.createHmac('sha256', key).update(json.iv + json.value).digest('hex');
    if (mac.length !== json.mac.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(json.mac))) return null;
    const iv = Buffer.from(json.iv, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    const out = Buffer.concat([decipher.update(Buffer.from(json.value, 'base64')), decipher.final()]).toString('utf8');
    return unserializeString(out);
  } catch (_) {
    return null;
  }
}

/** Plain text if the value is plain, decrypted text if we can, else null. */
function readable(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (!looksEncrypted(s)) return s;
  return decrypt(s);
}

module.exports = { isConfigured, looksEncrypted, decrypt, readable };
