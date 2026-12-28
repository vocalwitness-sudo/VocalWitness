import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { writeServerNotification, testimonyHref } from "./lib/notify.js";

// A) New comment → notify report owner
export const onCommentCreated = onDocumentCreated(
  "testimonies/{testimonyId}/comments/{commentId}",
  async (event) => {
    const data = event.data?.data();
    if (!data) return;
    const testimonyId = event.params.testimonyId;
    const fromUid = data.authorId;
    if (!fromUid) return;

    const tSnap = await db.collection("testimonies").doc(testimonyId).get();
    if (!tSnap.exists) return;
    const ownerId = tSnap.data()?.authorId;
    if (!ownerId || ownerId === fromUid) return;

    const isReply = !!data.parentId;
    await writeServerNotification(ownerId, {
      type: "reply",
      title: isReply ? "New reply" : "New comment",
      message: isReply
        ? "Someone replied on your report"
        : "Someone commented on your report",
      testimonyId,
      entityId: testimonyId,
      href: testimonyHref(testimonyId),
      fromUid,
      dedupeKey: `comment_${event.params.commentId}`,
    });
  }
);

// B) New corroboration (top-level collection used by corroboration.js)
export const onCorroborationCreated = onDocumentCreated(
  "corroborations/{corrId}",
  async (event) => {
    const data = event.data?.data();
    if (!data?.testimonyId || !data?.authorId) return;

    const tSnap = await db.collection("testimonies").doc(data.testimonyId).get();
    if (!tSnap.exists) return;
    const ownerId = tSnap.data()?.authorId;
    if (!ownerId || ownerId === data.authorId) return;

    await writeServerNotification(ownerId, {
      type: "corroboration",
      title: "New corroboration",
      message: "Someone corroborated your report",
      testimonyId: data.testimonyId,
      entityId: data.testimonyId,
      href: testimonyHref(data.testimonyId),
      fromUid: data.authorId,
      dedupeKey: `corr_${event.params.corrId}`,
    });
  }
);

// C) New sealed testimony → notify followers + process mentions
export const onTestimonyCreated = onDocumentCreated(
  "testimonies/{testimonyId}",
  async (event) => {
    const data = event.data?.data();
    if (!data?.authorId) return;
    const testimonyId = event.params.testimonyId;
    const authorId = data.authorId;
    const mentions = Array.isArray(data.mentions) ? data.mentions : [];

    // 1) Mentions (@username → resolve to uid via publicProfiles or users.username)
    for (const raw of mentions.slice(0, 10)) { // cap
      const username = String(raw).replace(/^@/, "").toLowerCase();
      if (!username) continue;
      const q = await db
        .collection("publicProfiles")
        .where("username", "==", username)
        .limit(1)
        .get();
      // fallback: users where username == 
      let targetUid = q.empty ? null : q.docs[0].id;
      if (!targetUid) {
        const uq = await db.collection("users").where("username", "==", username).limit(1).get();
        if (!uq.empty) targetUid = uq.docs[0].id;
      }
      if (!targetUid || targetUid === authorId) continue;

      await writeServerNotification(targetUid, {
        type: "mention",
        title: "You were mentioned",
        message: "Someone mentioned you in a sealed report",
        testimonyId,
        entityId: testimonyId,
        href: testimonyHref(testimonyId),
        fromUid: authorId,
        dedupeKey: `mention_${testimonyId}_${targetUid}`,
      });
    }

    // 2) Followers of author (array on users/{authorId}.followers)
    const authorSnap = await db.collection("users").doc(authorId).get();
    const followers = Array.isArray(authorSnap.data()?.followers)
      ? authorSnap.data().followers
      : [];
    // Cap fan-out for cost/safety
    for (const followerId of followers.slice(0, 50)) {
      if (!followerId || followerId === authorId) continue;
      await writeServerNotification(followerId, {
        type: "new_post",
        title: "New sealed report",
        message: "Someone you follow published a report",
        testimonyId,
        entityId: testimonyId,
        href: testimonyHref(testimonyId),
        fromUid: authorId,
        dedupeKey: `newpost_${testimonyId}_${followerId}`,
      });
    }
  }
);
