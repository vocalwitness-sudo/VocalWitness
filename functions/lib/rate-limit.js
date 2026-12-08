/**
 * functions/lib/rate-limit.js
 * Progressive rate limiting + audit logging
 */
import admin from "firebase-admin";
import { HttpsError } from "firebase-functions/v2/https";
import { writeAuditLog } from "./audit.js";

const db = () => admin.firestore();

/**
 * @param {string} uid
 * @param {string} action
 * @param {{ windowMs?: number, max?: number, progressive?: boolean }} options
 */
export async function enforceRateLimit(
  uid,
  action,
  { windowMs = 60_000, max = 5, progressive = true } = {}
) {
  if (!uid || !action) {
    throw new HttpsError(
      "invalid-argument",
      "uid and action are required for rate limiting."
    );
  }

  const ref = db().collection("rateLimits").doc(`${uid}_${action}`);
  const now = Date.now();

  let hitLimit = false;
  let nextViolations = 0;
  let effectiveWindowMs = windowMs;

  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    let windowStart = data.windowStart || 0;
    let count = data.count || 0;
    const violations = data.violations || 0;

    if (progressive && violations > 0) {
      effectiveWindowMs = windowMs * Math.min(4, 1 + violations);
    }

    if (now - windowStart >= effectiveWindowMs) {
      windowStart = now;
      count = 0;
    }

    if (count >= max) {
      hitLimit = true;
      nextViolations = violations + 1;
      tx.set(
        ref,
        {
          windowStart,
          count,
          lastRequest: now,
          action,
          violations: nextViolations,
          lastViolationAt: now,
          effectiveWindowMs,
        },
        { merge: true }
      );
      return;
    }

    tx.set(
      ref,
      {
        windowStart,
        count: count + 1,
        lastRequest: now,
        action,
        violations,
        effectiveWindowMs,
      },
      { merge: true }
    );
  });

  if (hitLimit) {
    writeAuditLog({
      action: "rate_limit_hit",
      performedBy: uid,
      targetId: action,
      targetType: "rate_limit",
      details: { max, windowMs, effectiveWindowMs, violations: nextViolations },
      severity: nextViolations >= 3 ? "warning" : "info",
    }).catch(() => {});

    throw new HttpsError(
      "resource-exhausted",
      `Rate limit: max ${max} ${action} per ${Math.round(effectiveWindowMs / 1000)}s.`
    );
  }
}
