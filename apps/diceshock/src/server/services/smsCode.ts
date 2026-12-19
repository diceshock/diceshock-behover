import { getSmsTmpCodeKey } from "../utils/auth";

const MAX_ATTEMPTS = 5;
export const SMS_PHONE_RE = /^1[3-9]\d{9}$/;
export const SMS_CODE_RE = /^\d{6}$/;

async function hashCode(code: string): Promise<string> {
  const bytes = new TextEncoder().encode(code);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function isValidSmsPhone(value: unknown): value is string {
  return typeof value === "string" && SMS_PHONE_RE.test(value);
}

export function isValidSmsCode(value: unknown): value is string {
  return typeof value === "string" && SMS_CODE_RE.test(value);
}

/**
 * Store a one-time code. D1 is authoritative for consumption/attempts; KV is
 * kept as a short-lived compatibility cache.
 */
export async function issueSmsCode(
  DB: D1Database,
  KV: KVNamespace,
  phone: string,
  code: string,
  ttlSeconds = 300,
) {
  if (!isValidSmsPhone(phone) || !isValidSmsCode(code))
    throw new Error("Invalid SMS code payload");
  if (import.meta.env.DEV) {
    await KV.put(getSmsTmpCodeKey(phone), code, {
      expirationTtl: ttlSeconds,
    });
  }
  try {
    const hash = await hashCode(code);
    await DB.prepare(
      `INSERT INTO sms_codes(phone, code_hash, expires_at, attempts, consumed_at)
       VALUES (?, ?, ?, 0, NULL)
       ON CONFLICT(phone) DO UPDATE SET
         code_hash = excluded.code_hash,
         expires_at = excluded.expires_at,
         attempts = 0,
         consumed_at = NULL`,
    )
      .bind(phone, hash, Date.now() + ttlSeconds * 1000)
      .run();
  } catch (error) {
    // Only tests/dev may run without the sms_codes migration; production
    // must not silently fall back to a non-atomic KV-only code.
    if (!import.meta.env.DEV) throw error;
    console.error("[sms-code] failed to persist D1 code", error);
  }
}

/**
 * Atomically consume the code. A wrong code increments the attempt counter;
 * five failures lock the code until it is re-issued.
 */
export async function consumeSmsCode(
  DB: D1Database,
  KV: KVNamespace,
  phone: unknown,
  code: unknown,
): Promise<boolean> {
  if (!isValidSmsPhone(phone) || !isValidSmsCode(code)) return false;
  const now = Date.now();
  let row: {
    code_hash: string;
    expires_at: number;
    attempts: number;
    consumed_at: number | null;
  } | null = null;
  try {
    row = await DB.prepare(
      `SELECT code_hash, expires_at, attempts, consumed_at
       FROM sms_codes WHERE phone = ?`,
    )
      .bind(phone)
      .first<{
        code_hash: string;
        expires_at: number;
        attempts: number;
        consumed_at: number | null;
      }>();
  } catch {
    row = null;
  }

  if (!row) {
    if (!import.meta.env.DEV) return false;
    // Transitional/dev fallback for codes issued by older code paths/tests.
    const legacy = await KV.get(getSmsTmpCodeKey(phone));
    if (!legacy || legacy !== code) return false;
    await KV.delete(getSmsTmpCodeKey(phone));
    return true;
  }
  if (
    row.consumed_at !== null ||
    row.expires_at <= now ||
    row.attempts >= MAX_ATTEMPTS
  )
    return false;

  const hash = await hashCode(code);
  if (row.code_hash !== hash) {
    await DB.prepare(
      `UPDATE sms_codes SET attempts = attempts + 1
       WHERE phone = ? AND consumed_at IS NULL AND attempts < ?`,
    )
      .bind(phone, MAX_ATTEMPTS)
      .run();
    return false;
  }

  const result = await DB.prepare(
    `UPDATE sms_codes SET consumed_at = ?
     WHERE phone = ? AND code_hash = ? AND consumed_at IS NULL
       AND expires_at > ? AND attempts < ?`,
  )
    .bind(now, phone, hash, now, MAX_ATTEMPTS)
    .run();
  if ((result.meta?.changes ?? 0) !== 1) return false;
  if (import.meta.env.DEV) await KV.delete(getSmsTmpCodeKey(phone));
  return true;
}
