// Fan chat guards (M5): per-user rate limiting (5 messages / 10 seconds) and
// AI moderation. Moderation uses an instant deterministic layer; when an LLM is
// configured a stricter async check can also block follow-up offences.

const windows = new Map(); // userId -> number[] timestamps

export function rateLimitOk(userId, limit = 5, windowMs = 10000) {
  const now = Date.now();
  const arr = (windows.get(userId) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    windows.set(userId, arr);
    return { ok: false, retryInMs: windowMs - (now - arr[0]) };
  }
  arr.push(now);
  windows.set(userId, arr);
  return { ok: true };
}
