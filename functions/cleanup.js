/**
 * functions/cleanup.js
 * Periodic garbage collection for operational hygiene.
 *
 * pendingMedia + R2 objects are owned ONLY by cleanupExpiredPendingMedia
 * (in index.js, with R2 secrets). Do not delete pendingMedia docs here or
 * R2 files will be orphaned.
 */
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";
import admin from "firebase-admin";

const db = admin.firestore();

export const operationalCleanup = onSchedule(
  {
    schedule: "every 6 hours",
    timeZone: "Africa/Lagos",
    memory: "256MiB",
    timeoutSeconds: 240,
  },
  async () => {
    const now = Date.now();
    let deleted = 0;

    // Old rate-limit documents (keep last 7 days)
    {
      const cutoff = now - 7 * 24 * 60 * 60 * 1000;
      const snap = await db
        .collection("rateLimits")
        .where("lastRequest", "<", cutoff)
        .limit(300)
        .get();

      if (!snap.empty) {
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        deleted += snap.size;
        logger.info(`Cleaned ${snap.size} old rateLimits`);
      }
    }

    // Very old soft-hidden content (policy: 2 years) – only mark, do not
    // hard-delete sealed evidence. Skipped for now; enable with explicit policy.

    logger.info(`operationalCleanup finished. Total docs cleaned: ${deleted}`);
  }
);
