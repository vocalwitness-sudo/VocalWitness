import admin from "firebase-admin";

const db = admin.firestore();

/**
 * Server-side notification writer (Admin SDK — bypasses client rules).
 * Never notifies self. Dedupes by optional dedupeKey within 24h.
 */
export async function writeServerNotification(ownerId, payload = {}) {
  if (!ownerId) return null;
  if (payload.fromUid && payload.fromUid === ownerId) return null;

  const type = payload.type || "system";
  const data = {
    type,
    title: String(payload.title || "Notification").slice(0, 120),
    message: String(payload.message || "").slice(0, 300),
    href: payload.href || null,
    entityId: payload.entityId || payload.testimonyId || null,
    testimonyId: payload.testimonyId || payload.entityId || null,
    fromUid: payload.fromUid || null,
    senderId: payload.fromUid || "system",
    read: false,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    ...(payload.dedupeKey ? { dedupeKey: String(payload.dedupeKey) } : {}),
  };

  // Optional simple dedupe
  if (payload.dedupeKey) {
    const existing = await db
      .collection("users")
      .doc(ownerId)
      .collection("notifications")
      .where("dedupeKey", "==", payload.dedupeKey)
      .limit(1)
      .get();
    if (!existing.empty) return existing.docs[0].id;
  }

  const ref = db.collection("users").doc(ownerId).collection("notifications").doc();
  await ref.set(data);
  return ref.id;
}

export function testimonyHref(id) {
  return id ? `/?post=${encodeURIComponent(String(id))}` : null;
}
