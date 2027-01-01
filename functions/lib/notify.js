import admin from "firebase-admin";
import { Resend } from "resend";

const db = admin.firestore();

/**
 * Server-side notification writer (Admin SDK — bypasses client rules).
 * Never notifies self. Dedupes by optional dedupeKey.
 * Also optionally sends email via Resend.
 */
export async function writeServerNotification(ownerId, payload = {}, resendApiKey = null) {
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

  // Email (non-blocking)
  try {
    await maybeSendEmailNotification(ownerId, payload, resendApiKey);
  } catch (e) {
    console.warn("Email notification failed:", e?.message || e);
  }

  return ref.id;
}

async function maybeSendEmailNotification(ownerId, payload, resendApiKey) {
  if (!resendApiKey) return;

  const userSnap = await db.collection("users").doc(ownerId).get();
  if (!userSnap.exists) return;

  const user = userSnap.data() || {};
  let email = user.email || null;

  if (!email) {
    try {
      const authUser = await admin.auth().getUser(ownerId);
      email = authUser.email || null;
    } catch (_) {}
  }
  if (!email) return;

  const prefs = user.notificationPrefs || {};
  if (prefs.email === false) return;
  // optional per-type:
  // if (payload.type === "reply" && prefs.emailComments === false) return;

  const title = payload.title || "VocalWitness notification";
  const message = payload.message || "";
  const path = payload.href || (payload.testimonyId ? `/?post=${payload.testimonyId}` : "/");
  const href = path.startsWith("http") ? path : `https://vocalwitness.com${path.startsWith("/") ? path : "/" + path}`;

  const resend = new Resend(resendApiKey);

  await resend.emails.send({
    // Until your domain is verified in Resend, use:
    from: "VocalWitness <onboarding@resend.dev>",
    // Later: "VocalWitness <notifications@vocalwitness.com>"
    to: email,
    subject: title,
    html: `
      <p>${escapeHtml(message)}</p>
      <p><a href="${href}">Open on VocalWitness</a></p>
      <p style="color:#666;font-size:12px">
        Manage notification preferences in your VocalWitness profile.
      </p>
    `,
  });
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function testimonyHref(id) {
  return id ? `/?post=${encodeURIComponent(String(id))}` : null;
}
