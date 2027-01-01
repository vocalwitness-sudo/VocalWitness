import admin from "firebase-admin";
import { Resend } from "resend";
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

const db = admin.firestore();
const resend = new Resend(process.env.RESEND_API_KEY); // or defineSecret + .value()

export async function writeServerNotification(ownerId, payload = {}) {
  // ... existing Firestore logic ...

  // Optional email (non-blocking)
  try {
    await maybeSendEmailNotification(ownerId, payload);
  } catch (e) {
    console.warn("Email notification failed:", e?.message || e);
  }

  return ref.id;
}

async function maybeSendEmailNotification(ownerId, payload) {
  const userSnap = await db.collection("users").doc(ownerId).get();
  if (!userSnap.exists) return;

  const user = userSnap.data();
  const email = user.email || (await admin.auth().getUser(ownerId)).email;
  if (!email) return;

  // Respect preferences (add these fields to user docs)
  const prefs = user.notificationPrefs || {};
  if (prefs.email === false) return;
  if (prefs[payload.type] === false) return; // e.g. emailComments, emailFollows

  const title = payload.title || "VocalWitness notification";
  const message = payload.message || "";
  const href = payload.href
    ? `https://vocalwitness.com${payload.href.startsWith("/") ? payload.href : "/" + payload.href}`
    : "https://vocalwitness.com";

  await resend.emails.send({
    from: "VocalWitness <notifications@yourdomain.com>", // verify domain in Resend
    to: email,
    subject: title,
    html: `
      <p>${escapeHtml(message)}</p>
      <p><a href="${href}">Open on VocalWitness</a></p>
      <p style="color:#666;font-size:12px">
        You can turn off email notifications in your profile settings.
      </p>
    `,
  });
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
