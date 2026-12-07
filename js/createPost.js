// js/createPost.js - Single secure testimony submission (Cloud Function only)
// Unified seal path: one hash function + processed-media hash only

import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-functions.js";
import { auth, app } from './firebase-config.js';
import { showToast, computeSHA256 } from './utils.js';
import { analyzeReportContent } from './moderation.js';
import { processAndUploadMedia } from './media-pipeline.js';
import { parsePostMetadata } from './utils/parser.js';
import { createEvidencePack } from './evidence-pack.js';

async function isPhoneCircleUser() {
  const user = auth.currentUser;
  if (!user) return false;
  try {
    const token = await user.getIdTokenResult();
    const t = token.claims || {};
    if (t.phone_verified === true) return true;
    if (t.tier === 'citizen_circle' || t.tier === 'witness_circle') return true;
  } catch (_) {}
  // fallback: provider
  return user.providerData?.some((p) => p.providerId === 'phone') === true;
}

function normalizeChannel(channel) {
  const allowed = [
    'citizen-talk', 'witness-voice',
    'citizen-circle', 'witness-circle',
    'citizen_talk', 'witness_voice',
  ];
  if (!allowed.includes(channel)) return 'citizen-talk';
  if (channel === 'citizen_talk') return 'citizen-talk';
  if (channel === 'witness_voice') return 'witness-voice';
  return channel;
}

function clearMediaDraft() {
  if (!window.activeSubmissionDraft) return;
  delete window.activeSubmissionDraft.imageUrl;
  delete window.activeSubmissionDraft.imageHash;
  delete window.activeSubmissionDraft.videoUrl;
  delete window.activeSubmissionDraft.videoHash;
  delete window.activeSubmissionDraft.audioUrl;
  delete window.activeSubmissionDraft.audioHash;
}

function notifyFeedAndComposer({ id, channel, fullPack }) {
  // 1. Clear media + inputs
  if (typeof window.clearComposer === 'function') {
    window.clearComposer();
  } else {
    // fallback
    if (typeof window.clearAllMedia === 'function') window.clearAllMedia();
    const main = document.getElementById('mainInput');
    if (main) main.value = '';
    const title = document.getElementById('testimonyTitle');
    if (title) title.value = '';
  }

  // 2. Collapse the big composer so the feed moves up
  if (typeof window.collapseComposer === 'function') {
    window.collapseComposer();
  }

  // 3. Refresh / prepend the new post
  if (typeof window.refreshPublicSquare === 'function') {
    window.refreshPublicSquare({ prependId: id, channel, highlight: true });
  } else if (typeof window.loadFeed === 'function') {
    window.loadFeed(channel, { force: true, prepend: id });
  } else {
    const square =
      document.getElementById('public-square') ||
      document.querySelector('[data-tab="square"]');
    if (square) {
      square.dispatchEvent(
        new CustomEvent('vw:refresh-feed', {
          detail: { id, channel, pack: fullPack },
        })
      );
    }
  }

  // 4. Scroll feed into view so user sees the new post (not empty space)
  setTimeout(() => {
    const feed =
      document.getElementById('testimonies-feed') ||
      document.getElementById('feed-container');
    if (feed) {
      feed.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, 400);
}

/**
 * Canonical publish entry — ALWAYS goes through submitTestimonySecure.
 * Hash is always of the processed bytes that were actually uploaded.
 */
export async function submitTestimony({
  content = '',
  channel = 'citizen-talk',
  mediaFile = null,
  imageFile = null,
  videoFile = null,
  audioFile = null,
  isAnonymous = undefined,
  onProgress = null,
  postingStyle = 'citizen',
  fieldNoteRole = null,
  fieldNoteOrg = null,
  mediaOriginClaim = null,
  observationType = null,
}) {
  const user = auth.currentUser;
  if (!user) {
    showToast("Please log in to submit a testimony.", "error");
    throw new Error("Unauthorized submission attempt.");
  }

  // Resolve Bold vs. Hidden identity when caller does not explicitly pass isAnonymous
  if (typeof isAnonymous !== 'boolean') {
    const boldCheckbox = document.getElementById('post-as-bold');
    const beBoldChecked = !!(boldCheckbox && boldCheckbox.checked);
    isAnonymous = !beBoldChecked;
  }

  // Resolve legacy single file → typed slots first
  if (mediaFile && !imageFile && !videoFile && !audioFile) {
    const mime = (mediaFile.type || '').toLowerCase();
    if (mime.startsWith('image/')) imageFile = mediaFile;
    else if (mime.startsWith('video/')) videoFile = mediaFile;
    else if (mime.startsWith('audio/')) audioFile = mediaFile;
    else imageFile = mediaFile;
  }

  // ---- Provenance fields (allow-listed; never break seal path) ----
  const ALLOWED_ORIGIN = new Set([
    'filmed_by_me',
    'received',
    'unknown',
    'synthetic',
    'none',
  ]);
  const ALLOWED_OBS = new Set([
    'first_hand',
    'field_note',
    'secondary',
    'test',
  ]);

  const hasAnyMedia = !!(imageFile || videoFile || audioFile);

  let safeOrigin = mediaOriginClaim || (hasAnyMedia ? 'unknown' : 'none');
  safeOrigin = String(safeOrigin);
  if (!ALLOWED_ORIGIN.has(safeOrigin)) {
    safeOrigin = hasAnyMedia ? 'unknown' : 'none';
  }
  if (!hasAnyMedia && safeOrigin === 'filmed_by_me') {
    safeOrigin = 'none';
  }

  let safeObs = observationType || 'first_hand';
  safeObs = String(safeObs);
  if (postingStyle === 'field-note') safeObs = 'field_note';
  if (!ALLOWED_OBS.has(safeObs)) safeObs = 'first_hand';

  // ===== SOFT PHONE VERIFICATION GATE (Mobile-Friendly) =====
  const phoneOk = await isPhoneCircleUser();
  if (!phoneOk && !window.__vwSkipPhoneNudge) {
    window.__vwSkipPhoneNudge = true;
    if (typeof showToast === 'function') {
      showToast('Publishing as Citizen. Verify phone later for Citizen Circle badge.', 'info');
    }
    // Non-blocking: publish continues smoothly without interrupting the user
  }

  const hasMedia = !!(imageFile || videoFile || audioFile);
  if (!content.trim() && !hasMedia) {
    showToast("Testimony must contain text or evidence media.", "error");
    throw new Error("Empty testimony payload.");
  }

  channel = normalizeChannel(channel);

  // ---- Orphan-media draft (retry support) ----
  // Survives a failed final seal so the next Publish can reuse already-uploaded bytes.
  window.activeSubmissionDraft = window.activeSubmissionDraft || {};
  const draft = window.activeSubmissionDraft;

  const reuseIfValid = (kind) => {
    const url = draft[`${kind}Url`];
    const hash = draft[`${kind}Hash`];
    if (
      typeof url === 'string' &&
      url.startsWith('https://media.vocalwitness.com/') &&
      typeof hash === 'string' &&
      /^[a-f0-9]{64}$/i.test(hash)
    ) {
      return { publicUrl: url, hash };
    }
    return null;
  };

  const saveDraftMedia = (kind, up) => {
    if (!up?.publicUrl || !up?.hash) return;
    draft[`${kind}Url`] = up.publicUrl;
    draft[`${kind}Hash`] = up.hash;
  };

  // AI pre-check — hard-block only on severe signals; otherwise allow + mark for review
  let moderationResult = {
    flagged: false,
    category: 'general',
    status: 'approved',
    flags: [],
  };
  if (content.trim().length > 0 && typeof analyzeReportContent === 'function') {
    try {
      const aiCheck = await analyzeReportContent(content.trim());
      if (aiCheck) {
        const score = Number(aiCheck.score ?? aiCheck.toxicityResult?.score ?? 0);
        const safety = Number(aiCheck.safetyScore ?? aiCheck.geminiResult?.safetyScore ?? 1);

        // Hard block only for clearly severe cases
        const hardBlock =
          aiCheck.isBlocked === true ||
          score >= 0.85 ||
          safety <= 0.25;

        if (hardBlock) {
          showToast("Submission contains content that violates community standards.", "error");
          throw new Error("Submission blocked by AI moderation rules.");
        }

        // Soft flag → still publish, but mark for steward review
        const softFlag = !!(aiCheck.flagged || aiCheck.isToxic || score > 0.5 || safety < 0.6);

        moderationResult = {
          flagged: softFlag,
          category: aiCheck.category || 'general',
          status: softFlag ? 'pending_review' : 'approved',
          flags: aiCheck.flags || aiCheck.categories || [],
          score,
          safetyScore: safety,
        };

        if (softFlag) {
          console.warn("[createPost] Content soft-flagged for review:", {
            score,
            safety,
            reasons: aiCheck.reason,
          });
        }
      }
    } catch (err) {
      if (err.message?.includes("blocked by AI moderation")) throw err;
      console.warn("AI moderation check failed or skipped:", err);
      // Continue publish — do not block when the moderation service is down
    }
  }
  showToast("Processing cryptographic seal...", "info");

  const folder =
    channel === 'witness-voice' || channel === 'witness-circle'
      ? 'witness-vault'
      : 'evidence';

  let imageUrl = null, videoUrl = null, audioUrl = null;
  let imageHash = null, videoHash = null, audioHash = null;

  const reportProgress = (p) => {
    if (typeof onProgress === 'function') onProgress(p);
  };

  // ===== UNIFIED MEDIA SEAL (with orphan-media reuse) =====
  if (imageFile) {
    const reused = reuseIfValid('image');
    if (reused) {
      console.log('[createPost] Reusing already-uploaded image');
      imageUrl = reused.publicUrl;
      imageHash = reused.hash;
    } else {
      showToast('🛡️ Sealing image...', 'info');
      const up = await processAndUploadMedia(imageFile, folder, reportProgress);
      if (!up?.publicUrl || !up?.hash) {
        throw new Error('Image upload or hash failed. Seal aborted.');
      }
      imageUrl = up.publicUrl;
      imageHash = up.hash;
      saveDraftMedia('image', up);
    }
  }

  if (videoFile) {
    const reused = reuseIfValid('video');
    if (reused) {
      console.log('[createPost] Reusing already-uploaded video');
      videoUrl = reused.publicUrl;
      videoHash = reused.hash;
    } else {
      showToast('🛡️ Sealing video...', 'info');
      const up = await processAndUploadMedia(videoFile, folder, reportProgress);
      videoUrl = up?.publicUrl;
      videoHash = up?.hash;
      if (!videoUrl || !videoHash) {
        throw new Error('Video upload or hash failed. Seal aborted.');
      }
      saveDraftMedia('video', up);
    }
  }

  if (audioFile) {
    const reused = reuseIfValid('audio');
    if (reused) {
      console.log('[createPost] Reusing already-uploaded audio');
      audioUrl = reused.publicUrl;
      audioHash = reused.hash;
    } else {
      showToast('🛡️ Sealing audio...', 'info');
      const up = await processAndUploadMedia(audioFile, folder, reportProgress);
      audioUrl = up?.publicUrl;
      audioHash = up?.hash;
      if (!audioUrl || !audioHash) {
        throw new Error('Audio upload or hash failed. Seal aborted.');
      }
      saveDraftMedia('audio', up);
    }
  }

  const { hashtags, mentions, cleanedContent } = parsePostMetadata(content);

  const bodyHash = cleanedContent.trim()
    ? await computeSHA256(cleanedContent.trim())
    : null;

  if (cleanedContent.trim() && !bodyHash) {
    throw new Error("Body hash failed. Seal aborted.");
  }

  const forensicHash = imageHash || videoHash || audioHash || bodyHash || null;

  // Resolve public label for this post
  const beBold = !isAnonymous; // isAnonymous already computed as !beBold

  let authorDisplayName = null;

  if (beBold) {
    // Bold: real name
    authorDisplayName = (user.displayName || '').trim() || null;
  } else {
    // Hidden: prefer @username on server, else null ("Anonymous Witness")
    // Do NOT send real displayName when not Bold
    authorDisplayName = null;
  }

  // ===== EVIDENCE PACK (required for integrity) =====
  let firestorePack = null;
  let packCoreHash = null;
  let fullPack = null;

  try {
    const packResult = await createEvidencePack({
      content: cleanedContent || '',
      bodyHash: bodyHash || null,
      media: {
        imageUrl,
        imageHash,
        videoUrl,
        videoHash,
        audioUrl,
        audioHash,
      },
      identity: {
        mode: isAnonymous ? 'ANONYMOUS' : 'IDENTIFIED',
        authorId: user.uid,
        displayName: authorDisplayName,
      },
      channel,
      forensicHash,
      testimonyId: null,
    });
    firestorePack = packResult.firestorePack;
    packCoreHash = packResult.packCoreHash;
    fullPack = packResult.fullPack;
  } catch (packErr) {
    console.error("Evidence pack generation failed:", packErr);
    showToast("Could not build Evidence Pack. Please try again.", "error");
    throw new Error("Evidence Pack required for sealed testimony.");
  }

  showToast("Sealing on server...", "info");

  // Force a fresh App Check token
  try {
    const { getToken } = await import("https://www.gstatic.com/firebasejs/11.0.0/firebase-app-check.js");
    const { appCheck } = await import('./firebase-config.js');
    if (appCheck) {
      const result = await getToken(appCheck, true); // forceRefresh
      console.log("[AppCheck] token length:", result?.token?.length || 0);
    } else {
      console.warn("[AppCheck] appCheck instance is null");
    }
  } catch (err) {
    console.warn("[AppCheck] getToken failed:", err?.message || err);
  }

  const functions = getFunctions(app, 'us-central1');
  const submitSecure = httpsCallable(functions, "submitTestimonySecure");

  // Determine phone verification status to pass to server
  await user.getIdTokenResult().catch(() => ({ claims: {} }));
  const authorPhoneVerified = phoneOk;

  // Final integrity gate – never call server with broken media
  if (
    (imageFile && (!imageUrl || !imageHash)) ||
    (videoFile && (!videoUrl || !videoHash)) ||
    (audioFile && (!audioUrl || !audioHash))
  ) {
    throw new Error("Media seal incomplete. Aborting submit.");
  }

  let response;
  try {
    response = await submitSecure({
      content: cleanedContent || '',
      channel,
      isAnonymous: !!isAnonymous,
      authorDisplayName,
      authorPhoneVerified,
      forensicHash,
      imageUrl,
      videoUrl,
      audioUrl,
      imageHash,
      videoHash,
      audioHash,
      bodyHash,
      hashtags: hashtags || [],
      mentions: mentions || [],
      postingStyle: postingStyle === 'field-note' ? 'field-note' : 'citizen',
      fieldNoteRole: postingStyle === 'field-note' ? (fieldNoteRole || null) : null,
      fieldNoteOrg: postingStyle === 'field-note' ? (fieldNoteOrg || null) : null,
      mediaOriginClaim: safeOrigin,
      observationType: safeObs,
      evidencePack: firestorePack,
      packCoreHash,
    });
  } catch (err) {
    console.error('[createPost] submitTestimonySecure failed', err);
    const hasUploadedMedia = !!(imageUrl || videoUrl || audioUrl);

    if (hasUploadedMedia) {
      console.warn('[createPost] Orphaned media URLs (for cleanup later):', {
        imageUrl,
        videoUrl,
        audioUrl,
      });
      showToast(
        'Media already uploaded. Tap Publish again to finish sealing — no need to re-select files.',
        'error'
      );
    } else {
      showToast(err.message || 'Publish failed. Please try again.', 'error');
    }
    throw err;
  }

  const resData = response.data || {};
  const id = typeof resData === 'string' ? resData : (resData.id || resData.testimonyId);

  if (!id) {
    throw new Error('Secure submit returned no document ID.');
  }

  // Seal succeeded — clear orphan-media draft so the next post starts clean
  clearMediaDraft();

  // Attach real ID to the full pack for download & verification
  if (fullPack) {
    fullPack.packId = id;
    fullPack.verifyUrl =
      fullPack.verifyUrl ||
      `https://vocalwitness.com/verify.html?id=${id}&h=${packCoreHash || forensicHash || ''}`;
  }

  // ===== SUCCESS UI & SMART FEED UPDATE (only after real ID is confirmed) =====
  if (moderationResult.status === 'pending_review') {
    showToast("⚠️ Testimony submitted (server sealed – pending review).", "warning");
  } else {
    showToast("🛡️ Report sealed and protected", "success");
    if (typeof window.showSealSuccess === 'function') {
      window.showSealSuccess({
        title: 'Sealed ✓',
        subtitle: 'Your evidence is now part of the public record',
        testimonyId: id,
        pack: fullPack,
      });
    }
  }

  notifyFeedAndComposer({ id, channel, fullPack });

  return {
    id,
    fullPack,
    packCoreHash,
    forensicHash,
    channel,
  };
}
