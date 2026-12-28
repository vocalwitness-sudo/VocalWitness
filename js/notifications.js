// js/notifications.js - Real-time Notification Listener & Fallback Engine (I18n Modernized)
import { db, auth } from './firebase-config.js';
import { applyTranslations, t } from './i18n.js';
import {
  collection,
  query,
  orderBy,
  onSnapshot,
  doc,
  setDoc,
  updateDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

let unsubscribeNotifs = null;
let currentSubscribedUid = null;
let cachedNotifications = [];
let lastUnreadCount = 0;

function escapeHTML(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

if (typeof window !== "undefined" && !window.__vwNotificationsLangWired) {
  window.__vwNotificationsLangWired = true;
  window.addEventListener("languageChanged", () => {
    applyTranslations();
    updateNotificationBadge(lastUnreadCount);
    renderNotificationList(cachedNotifications);
  });
}

export function initNotifications(targetUid) {
  if (!targetUid) {
    stopNotificationListener();
    lastUnreadCount = 0;
    updateNotificationBadge(0);
    renderNotificationList([]);
    return;
  }

  const currentUser = auth.currentUser;

  // GUARD: Ensure user is signed in AND matches targetUid before listening
  if (!currentUser || currentUser.uid !== targetUid) {
    stopNotificationListener();
    lastUnreadCount = 0;
    updateNotificationBadge(0);
    renderNotificationList([]);
    return;
  }

  // Already active for this user
  if (unsubscribeNotifs && currentSubscribedUid === targetUid) {
    setupNotificationEventListeners();
    return;
  }

  stopNotificationListener();
  attachNotificationListener(targetUid);
  setupNotificationEventListeners();
}

function attachNotificationListener(uid) {
  currentSubscribedUid = uid;
  const notificationsRef = collection(db, "users", uid, "notifications");
  const q = query(notificationsRef, orderBy("createdAt", "desc"));

  unsubscribeNotifs = onSnapshot(
    q,
    (snapshot) => {
      handleSnapshot(snapshot);
    },
    (error) => {
      if (error.code === "permission-denied") {
        console.warn(`🔔 Permission denied for path: users/${uid}/notifications`);
        stopNotificationListener();
        return;
      }
      console.warn(
        "🔔 Notification ordered query failed or requires index. Activating fallback...",
        error.code
      );
      stopNotificationListener();
      fallbackUnorderedListener(uid);
    }
  );
}

function updateNotificationBadge(count) {
  lastUnreadCount = count;
  const badge = document.getElementById("notification-badge");
  const badgeMobile = document.getElementById("notification-badge-mobile");
  const tag = document.getElementById("notification-count-tag");
  const display = count > 99 ? "99+" : String(count);

  if (badge) {
    badge.textContent = display;
    badge.classList.toggle("hidden", count === 0);
  }
  if (badgeMobile) {
    badgeMobile.textContent = display;
    badgeMobile.classList.toggle("hidden", count === 0);
  }
  if (tag) {
    tag.textContent = `${display} ${t("common.new", "new")}`;
  }
}

function fallbackUnorderedListener(uid) {
  currentSubscribedUid = uid;
  const notificationsRef = collection(db, "users", uid, "notifications");

  unsubscribeNotifs = onSnapshot(
    notificationsRef,
    (snapshot) => {
      const notifications = [];
      let unreadCount = 0;

      snapshot.forEach((docSnap) => {
        const data = docSnap.data();
        if (!data.read) unreadCount++;
        notifications.push({ id: docSnap.id, ...data });
      });

      // In-memory sort fallback
      notifications.sort((a, b) => {
        const timeA = parseTime(a.createdAt);
        const timeB = parseTime(b.createdAt);
        return timeB - timeA;
      });

      cachedNotifications = notifications;
      updateNotificationBadge(unreadCount);
      renderNotificationList(notifications);
    },
    (err) => {
      if (err.code === "permission-denied") {
        console.warn(`🔔 Fallback listener permission-denied for users/${uid}/notifications`);
        stopNotificationListener();
      } else {
        console.error("🔔 Fallback Notification Listener Error:", err);
      }
    }
  );
}

export function stopNotificationListener() {
  if (unsubscribeNotifs) {
    unsubscribeNotifs();
    unsubscribeNotifs = null;
  }
  currentSubscribedUid = null;
  cachedNotifications = [];
}

/**
 * Write a corroboration notification for the report owner.
 */
export async function notifyCorroboration(ownerId, corroboratorId, testimonyId) {
  if (!ownerId || !corroboratorId || !testimonyId) return;

  try {
    const notifRef = doc(collection(db, "users", ownerId, "notifications"));
    await setDoc(notifRef, {
      type: "corroboration",
      title: t("notifications.corroborationTitle", "New corroboration"),
      message: t("notifications.corroborationMsg", "Someone corroborated your report"),
      testimonyId,
      entityId: testimonyId,
      href: buildTestimonyHref(testimonyId),
      fromUid: corroboratorId,
      senderId: corroboratorId,
      read: false,
      createdAt: serverTimestamp()
    });
  } catch (err) {
    console.warn("notifyCorroboration failed:", err);
  }
}

/**
 * Build a safe in-app href for a testimony (deep link).
 */
export function buildTestimonyHref(testimonyId) {
  if (!testimonyId) return null;
  const id = encodeURIComponent(String(testimonyId));
  // Prefer query the feed/router already understands; adjust later if needed
  return `/?post=${id}`;
}

/**
 * Generic notification writer (client path).
 * Rules require type in allow-list and fromUid/senderId == auth.uid when client-written.
 */
export async function writeUserNotification(ownerId, payload = {}) {
  if (!ownerId || !auth.currentUser) return;
  // Never notify yourself
  if (ownerId === auth.currentUser.uid) return;

  const type = payload.type || "system";
  const allowed = new Set([
    "mention",
    "reply",
    "vote",
    "system",
    "witness_alert",
    "corroboration",
  ]);
  if (!allowed.has(type)) {
    console.warn("writeUserNotification: type not allowed by rules:", type);
    return;
  }

  try {
    const notifRef = doc(collection(db, "users", ownerId, "notifications"));
    const entityId = payload.entityId || payload.testimonyId || null;
    const href =
      payload.href ||
      (entityId ? buildTestimonyHref(entityId) : null);

    await setDoc(notifRef, {
      type,
      title: String(payload.title || "Notification").slice(0, 120),
      message: String(payload.message || "").slice(0, 300),
      href: href || null,
      entityId: entityId || null,
      testimonyId: payload.testimonyId || entityId || null,
      fromUid: auth.currentUser.uid,
      senderId: auth.currentUser.uid,
      read: false,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("writeUserNotification failed:", err);
  }
}

/**
 * Notify report owner of a new comment or reply.
 */
export async function notifyComment(ownerId, fromUid, testimonyId, isReply = false) {
  if (!ownerId || !fromUid || !testimonyId) return;
  if (ownerId === fromUid) return;

  await writeUserNotification(ownerId, {
    type: isReply ? "reply" : "reply", // rules allow "reply"; use reply for both top-level and nested
    title: isReply
      ? t("notifications.replyTitle", "New reply")
      : t("notifications.commentTitle", "New comment"),
    message: isReply
      ? t("notifications.replyMsg", "Someone replied on your report")
      : t("notifications.commentMsg", "Someone commented on your report"),
    testimonyId,
    entityId: testimonyId,
    href: buildTestimonyHref(testimonyId),
  });
}

function handleSnapshot(snapshot) {
  const notifications = [];
  let unreadCount = 0;

  snapshot.forEach((docSnap) => {
    const data = docSnap.data();
    if (!data.read) unreadCount++;
    notifications.push({ id: docSnap.id, ...data });
  });

  cachedNotifications = notifications;
  updateNotificationBadge(unreadCount);
  renderNotificationList(notifications);
}

function parseTime(createdAt) {
  if (!createdAt) return 0;
  if (createdAt.toMillis) return createdAt.toMillis();
  if (createdAt.toDate) return createdAt.toDate().getTime();
  const parsed = new Date(createdAt).getTime();
  return isNaN(parsed) ? 0 : parsed;
}

function renderNotificationList(notifications) {
  const listContainer = document.getElementById("notification-list");
  if (!listContainer) return;

  if (!notifications || notifications.length === 0) {
    listContainer.innerHTML = `
      <div class="p-8 text-center text-zinc-500">
          <p class="text-2xl mb-1" aria-hidden="true">🔔</p>
          <p class="text-sm">${escapeHTML(t("notifications.empty", "No notifications yet"))}</p>
      </div>`;
    return;
  }

  let html = '<div class="divide-y divide-zinc-800/60">';

  notifications.forEach((item) => {
    const isUnread = !item.read;
    let timeStr = t("notifications.recently", "Recently");

    if (item.createdAt?.toDate) {
      timeStr = item.createdAt.toDate().toLocaleString();
    } else if (item.createdAt) {
      const parsed = new Date(item.createdAt);
      if (!isNaN(parsed.getTime())) timeStr = parsed.toLocaleString();
    }

   const href = item.href || (item.testimonyId ? buildTestimonyHref(item.testimonyId) : "") || "";
    html += `
      <div data-notif-id="${escapeHTML(item.id)}"
           data-notif-href="${escapeHTML(href)}"
           data-entity-id="${escapeHTML(item.entityId || item.testimonyId || "")}"
           class="p-4 hover:bg-zinc-800/40 transition cursor-pointer ${
        isUnread ? "bg-emerald-950/20 border-l-2 border-emerald-500" : ""
      }">
          <div class="flex items-start justify-between gap-2">
              <p class="text-xs font-semibold text-zinc-200">${escapeHTML(
                item.title || t("notifications.systemTitle", "System Notification")
              )}</p>
              <span class="text-[10px] text-zinc-500 whitespace-nowrap">${escapeHTML(timeStr)}</span>
          </div>
          <p class="text-xs text-zinc-400 mt-1">${escapeHTML(
            item.message || item.body || ""
          )}</p>
      </div>`;
  });

  html += "</div>";
  listContainer.innerHTML = html;
}

// CSP-Compliant Event Delegation for Notification Clicks
function setupNotificationEventListeners() {
  const listContainer = document.getElementById("notification-list");
  if (!listContainer) return;

  if (listContainer.dataset.listenerAttached === "true") return;
  listContainer.dataset.listenerAttached = "true";

  listContainer.addEventListener("click", async (e) => {
    const card = e.target.closest("[data-notif-id]");
    if (!card) return;

    const notifId = card.getAttribute("data-notif-id");
    if (!notifId || !auth.currentUser) return;

    const href = card.getAttribute("data-notif-href") || "";
    const entityId = card.getAttribute("data-entity-id") || "";

    try {
      const notifRef = doc(db, "users", auth.currentUser.uid, "notifications", notifId);
      await updateDoc(notifRef, { read: true });
      card.classList.remove("bg-emerald-950/20", "border-l-2", "border-emerald-500");
    } catch (err) {
      console.warn("Failed to mark notification as read:", err);
    }

    // Deep-link after mark-read (non-blocking if navigation fails)
    try {
      if (href && href.startsWith("/")) {
        if (typeof window.vwOpenPost === "function" && entityId) {
          window.vwOpenPost(entityId);
        } else if (typeof window.openCommentModal === "function" && entityId) {
          window.openCommentModal(entityId);
        } else {
          window.location.href = href;
        }
      } else if (entityId && typeof window.openCommentModal === "function") {
        window.openCommentModal(entityId);
      }
    } catch (navErr) {
      console.warn("Notification navigation failed:", navErr);
    }
  });
}
export async function notifyFollow(targetUid, fromUid) {
  if (!targetUid || !fromUid || targetUid === fromUid) return;
  await writeUserNotification(targetUid, {
    type: "follow",
    title: t("notifications.followTitle", "New follower"),
    message: t("notifications.followMsg", "Someone started following you"),
    href: null, // or /profile?uid=...
    entityId: fromUid,
  });
}

// Expand allowed types in writeUserNotification:
const allowed = new Set([
  "mention", "reply", "vote", "system", "witness_alert", "corroboration",
  "follow", "new_post",
]);

export async function markAllNotificationsAsRead() {
  if (!auth.currentUser || cachedNotifications.length === 0) return;
  const uid = auth.currentUser.uid;

  try {
    const unreadItems = cachedNotifications.filter((n) => !n.read);
    await Promise.all(
      unreadItems.map((item) =>
        updateDoc(doc(db, "users", uid, "notifications", item.id), { read: true })
      )
    );
    updateNotificationBadge(0);
  } catch (err) {
    console.warn("Failed to mark all notifications as read:", err);
  }
}
