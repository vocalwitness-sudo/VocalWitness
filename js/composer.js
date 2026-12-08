// js/composer.js - Hardened Post & Testimony Composer + Real-time AI Analysis & Video Security
import { uploadMedia } from './upload.js';
import { showToast } from './utils.js';
import { getCurrentUserTier, TIERS, calculateVideoUploadCost } from './tier.js';
import { db, auth } from './firebase-config.js';
import { validateVideoFile } from './video-validator.js';
import { calculateSyntheticScoreFromMetadata, evaluateClientSyntheticAdvisory } from './ai-services.js';
import {
    collection,
    addDoc,
    serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";
import { logSecurityAudit } from './audit.js';
import { prepareAnonymousSubmission } from './onboarding.js';
import { publishTestimonyOrQueue } from './db.js';
import { analyzeReportContent, classifyCategory } from './moderation.js';
import {
  resetMediaState,
  clearAllMedia,
  setImageFile,
  setVideoFile,
  setAudioFile,
  getActiveMedia
} from './media.js';
import { applyTranslations, t } from './i18n.js';

// ===== State =====
let isSubmitting = false;
let aiAnalysisDebounceTimer = null;
let lastAnalyzedText = '';

/** Current posting style for the composer. 'citizen' | 'field-note' */
let currentPostingStyle = 'citizen';
let selectedRole = null;

// Expose so main.js publish path can read it
if (typeof window !== 'undefined') {
  window.currentPostingStyle = currentPostingStyle;
}

function escapeHTML(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Safely get user tier string
 */
async function getUserTier() {
    try {
        return await getCurrentUserTier();
    } catch (e) {
        console.warn('Failed to fetch tier, falling back to citizen:', e);
        return TIERS.CITIZEN;
    }
}

/**
 * Audit helper
 */
async function logAuditEvent(uid, eventType, metadata = {}) {
    try {
        if (typeof logSecurityAudit === 'function') {
            await logSecurityAudit(uid, eventType, metadata);
        }
    } catch (err) {
        console.warn('Audit logging failed:', err);
    }
}

/**
 * Show the existing Video Policy modal (from HTML)
 */
function showVideoPolicyModal(customMessage) {
  const modal = document.getElementById('video-policy-modal');
  const fallbackMsg = customMessage || t('videoPolicyRestrictionToast', 'Video policy restriction applied');
  if (!modal) {
    console.warn('[composer] video-policy-modal not found in DOM');
    showToast(fallbackMsg, 'warning');
    return;
  }
  const msgEl = document.getElementById('video-policy-msg');
  if (msgEl && customMessage) {
    msgEl.textContent = customMessage;
  }
  if (typeof window.openVideoPolicyModal === 'function') {
    window.openVideoPolicyModal(customMessage);
  } else {
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    modal.setAttribute('aria-hidden', 'false');
  }
}

/**
 * Show / hide Field Note role + org fields and keep currentPostingStyle in sync.
 */
function syncPostingStyleUI() {
  const select = document.getElementById('postingStyleSelect');
  const fields = document.getElementById('field-note-panel');
  if (!select) return;

  const style = select.value === 'field-note' ? 'field-note' : 'citizen';
  currentPostingStyle = style;
  window.currentPostingStyle = style;

  if (fields) {
    fields.classList.toggle('hidden', style !== 'field-note');
  }

  if (style === 'citizen') {
    const role = document.getElementById('field-note-role');
    const org  = document.getElementById('field-note-org');
    if (role) role.value = '';
    if (org)  org.value  = '';
  }
}

/**
 * Collect Field Note values for the publish payload.
 * Returns { postingStyle, fieldNoteRole, fieldNoteOrg }
 */
export function getFieldNoteValues() {
  const style = currentPostingStyle === 'field-note' ? 'field-note' : 'citizen';
  if (style !== 'field-note') {
    return { postingStyle: 'citizen', fieldNoteRole: null, fieldNoteOrg: null };
  }
  const role = document.getElementById('field-note-role')?.value.trim() || null;
  const org  = document.getElementById('field-note-org')?.value.trim()  || null;
  return {
    postingStyle: 'field-note',
    fieldNoteRole: role || null,
    fieldNoteOrg:  org  || null,
  };
}

/**
 * Handles bandwidth/overage payment prompts for large video uploads
 */
async function triggerOveragePaymentModal(feeUSD, reason) {
    return new Promise((resolve) => {
        const formattedFee = `$${feeUSD.toFixed(2)} USD`;
        const promptText = t(
            'bandwidthFeePrompt',
            'Bandwidth / Infrastructure Fee Notice:\n\n{reason}\n\nFee: {fee} (Payable via Paystack or USDT).\n\nWould you like to proceed to payment to finalize this upload?',
            { reason: reason || '', fee: formattedFee }
        );
        const userChoice = confirm(promptText);
        if (userChoice) {
            const supportModal = document.getElementById('support-modal') || document.getElementById('paymentModal');
            if (supportModal) {
                supportModal.classList.remove('hidden');
            } else {
                showToast(
                    t('completePaymentSupportModalToast', 'Please complete payment of {fee} via the Support Modal to proceed.', { fee: formattedFee }),
                    'info'
                );
            }
            resolve(true);
        } else {
            resolve(false);
        }
    });
}

/**
 * Renders or reveals the mandatory Media Origin Claim dropdown
 */
function renderMediaOriginClaimUI() {
    let container = document.getElementById('media-claim-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'media-claim-container';
        container.className = 'mt-3 p-3 rounded-xl border border-zinc-700/60 bg-zinc-900/80 text-zinc-300 text-xs transition-all duration-300';
        const fileInput = document.getElementById('media-input') ||
                          document.getElementById('photoInput') ||
                          document.getElementById('media-file-input') ||
                          document.getElementById('mediaFileInput');
        if (fileInput && fileInput.parentNode) {
            fileInput.parentNode.insertBefore(container, fileInput.nextSibling);
        }
    }

    const currentVal = document.getElementById('mediaOriginClaim')?.value || 'filmed_by_me';
    container.innerHTML = `
        <div class="flex items-center gap-1.5 font-semibold text-emerald-400 mb-1">
            <span aria-hidden="true">🛡️</span> ${escapeHTML(t('mandatoryMediaOriginTitle', 'Mandatory Media Origin Claim (C2PA Aligned)'))}
        </div>
        <select id="mediaOriginClaim" class="w-full bg-zinc-800 border border-zinc-700 text-zinc-200 rounded-lg px-2.5 py-1.5 text-xs focus:outline-none focus:border-emerald-500">
            <option value="filmed_by_me" ${currentVal === 'filmed_by_me' ? 'selected' : ''}>${escapeHTML(t('originClaimDirectCapture', 'Direct Capture (Filmed / Recorded by me)'))}</option>
            <option value="received" ${currentVal === 'received' ? 'selected' : ''}>${escapeHTML(t('originClaimReceived', 'Received / Forwarded (From messaging / web)'))}</option>
            <option value="unknown" ${currentVal === 'unknown' ? 'selected' : ''}>${escapeHTML(t('originClaimUnknown', 'Unknown Source / Unverified'))}</option>
            <option value="synthetic" ${currentVal === 'synthetic' ? 'selected' : ''}>${escapeHTML(t('originClaimSynthetic', 'AI Assisted / Generated Media'))}</option>
        </select>
        <p class="text-[10px] text-zinc-400 mt-1.5 leading-tight">
            ${escapeHTML(t('mediaOriginClaimHelpText', 'Accurate origin claims preserve cryptographic trust scores. False claims route posts to steward review. Aligns with C2PA Content Credentials principles.'))}
        </p>
    `;
    container.classList.remove('hidden');
}

/**
 * Hides and resets the Media Origin Claim UI
 */
function clearMediaOriginClaimUI() {
    const container = document.getElementById('media-claim-container');
    if (container) {
        container.classList.add('hidden');
        const select = document.getElementById('mediaOriginClaim');
        if (select) select.value = 'filmed_by_me';
    }
}

/**
 * Utility to extract the selected origin claim value safely
 */
function getSelectedMediaOriginClaim() {
    const claimSelect = document.getElementById('mediaOriginClaim');
    return claimSelect ? claimSelect.value : 'unknown';
}
/** Allowed origin claims — keep in sync with server */
const MEDIA_ORIGIN_CLAIMS = new Set([
  'filmed_by_me',
  'received',
  'unknown',
  'synthetic',
  'none',
]);

/** Allowed observation types — keep in sync with server */
const OBSERVATION_TYPES = new Set([
  'first_hand',
  'field_note',
  'secondary',
  'test',
]);

/**
 * Safe integrity fields for seal payload.
 * Never throws; always returns valid allow-listed values.
 */
export function getComposerIntegrityFields({ hasMedia = false } = {}) {
  let claim = 'none';
  try {
    if (typeof getSelectedMediaOriginClaim === 'function') {
      claim = getSelectedMediaOriginClaim() || 'none';
    } else {
      const el = document.getElementById('mediaOriginClaim');
      claim = el?.value || 'none';
    }
  } catch (_) {
    claim = 'none';
  }

  if (!MEDIA_ORIGIN_CLAIMS.has(claim)) claim = hasMedia ? 'unknown' : 'none';
  if (!hasMedia && claim === 'filmed_by_me') claim = 'none';

  let observationType = 'first_hand';
  try {
    const style =
      (typeof window !== 'undefined' && window.currentPostingStyle) ||
      document.getElementById('postingStyleSelect')?.value ||
      'citizen';

    if (style === 'field-note') {
      observationType = 'field_note';
    } else {
      const obsEl = document.getElementById('observationTypeSelect');
      if (obsEl && OBSERVATION_TYPES.has(obsEl.value)) {
        observationType = obsEl.value;
      }
    }
  } catch (_) {
    observationType = 'first_hand';
  }

  if (!OBSERVATION_TYPES.has(observationType)) observationType = 'first_hand';

  return {
    mediaOriginClaim: claim,
    observationType,
  };
}

/**
 * Renders or updates a live quota and provenance badge under the media picker
 */
function renderMediaTrustBadge(costInfo, file, validationResult) {
    let container = document.getElementById('media-quota-badge');
    if (!container) {
        container = document.createElement('div');
        container.id = 'media-quota-badge';
        container.className = 'mt-2 p-3 rounded-xl border text-xs transition-all duration-300';
        const fileInput = document.getElementById('media-input') ||
                          document.getElementById('photoInput') ||
                          document.getElementById('media-file-input') ||
                          document.getElementById('mediaFileInput');
        if (fileInput && fileInput.parentNode) {
            fileInput.parentNode.insertBefore(container, fileInput.nextSibling);
        }
    }
    if (!file || (!costInfo && !validationResult)) {
        container.classList.add('hidden');
        return;
    }
    const fileMB = (file.size / (1024 * 1024)).toFixed(1);
    if (costInfo?.blocked) {
        container.className = 'mt-2 p-3 rounded-xl border border-red-500/40 bg-red-950/20 text-red-300 text-xs';
        container.innerHTML = `
            <div class="flex items-center justify-between">
                <span class="font-semibold text-red-400"><span aria-hidden="true">⚠️</span> ${escapeHTML(t('uploadLimitExceededLabel', 'Upload Limit Exceeded'))}</span>
                <span class="font-mono text-[11px]">${escapeHTML(fileMB)} MB</span>
            </div>
            <p class="mt-1 text-slate-300">${escapeHTML(costInfo.reason || '')}</p>
        `;
    } else if (validationResult?.syntheticScore > 0.65) {
        container.className = 'mt-2 p-3 rounded-xl border border-red-500/40 bg-red-950/20 text-red-300 text-xs';
        const pct = (validationResult.syntheticScore * 100).toFixed(0);
        const advisory = validationResult.syntheticAdvisory || t('likelyAiGeneratedDefault', 'Likely AI-generated or heavily manipulated');
        container.innerHTML = `
            <div class="flex items-center justify-between">
                <span class="font-semibold text-red-400"><span aria-hidden="true">⚠️</span> ${escapeHTML(t('highSyntheticProbabilityLabel', 'High Synthetic Probability'))}</span>
                <span class="font-mono text-[11px]">${escapeHTML(fileMB)} MB</span>
            </div>
            <p class="mt-1 text-slate-300">
                ${escapeHTML(t('syntheticScoreLine', 'Score: {pct}% — {advisory}', { pct, advisory }))}
            </p>
        `;
    } else if (validationResult?.provenance === 'c2pa_sealed') {
        container.className = 'mt-2 p-3 rounded-xl border border-emerald-500/40 bg-emerald-950/20 text-emerald-300 text-xs';
        container.innerHTML = `
            <div class="flex items-center justify-between">
                <span class="font-semibold text-emerald-400">${escapeHTML(t('c2paVerifiedBadge', '✓ C2PA Cryptographically Verified'))}</span>
                <span class="font-mono text-[11px]">${escapeHTML(fileMB)} MB</span>
            </div>
            <p class="mt-1 text-emerald-200/80">${escapeHTML(t('c2paVerifiedDesc', 'Valid hardware or software signature confirmed intact (Content Credentials).'))}</p>
        `;
    } else if (validationResult?.editorDetected) {
        const sigs = validationResult.detectedSignatures?.join(', ') || t('nleDetectedFallback', 'NLE detected');
        container.className = 'mt-2 p-3 rounded-xl border border-amber-500/40 bg-amber-950/20 text-amber-300 text-xs';
        container.innerHTML = `
            <div class="flex items-center justify-between">
                <span class="font-semibold text-amber-400"><span aria-hidden="true">⚠️</span> ${escapeHTML(t('editedStreamDetectedLabel', 'Edited Stream Detected'))}</span>
                <span class="font-mono text-[11px]">${escapeHTML(fileMB)} MB</span>
            </div>
            <p class="mt-1 text-slate-300">${escapeHTML(t('signaturesFoundText', 'Signatures found: {sigs}. Flagged for review.', { sigs }))}</p>
        `;
    } else {
        container.className = 'mt-2 p-3 rounded-xl border border-zinc-700 bg-zinc-900/80 text-zinc-300 text-xs';
        container.innerHTML = `
            <div class="flex items-center justify-between">
                <span class="font-semibold text-zinc-200"><span aria-hidden="true">📁</span> ${escapeHTML(t('mediaReadyBadge', 'Media Ready'))}</span>
                <span class="font-mono text-[11px]">${escapeHTML(fileMB)} MB</span>
            </div>
            <p class="mt-1 text-zinc-400">${escapeHTML(t('standardMediaVerifiedDesc', 'Standard file verification completed. Consider C2PA signing for stronger provenance.'))}</p>
        `;
    }
    container.classList.remove('hidden');
}

function clearMediaQuotaBadge() {
    const container = document.getElementById('media-quota-badge');
    if (container) {
        container.classList.add('hidden');
        container.innerHTML = '';
    }
}

function clearAiFeedback() {
    const box = document.getElementById('composer-ai-feedback');
    if (box) {
        box.classList.add('hidden');
        box.innerHTML = '';
    }
}

function renderEmptyPreviewPlaceholder(previewArea) {
  previewArea.innerHTML = `
    <div id="preview-empty" class="text-center">
      <p class="text-sm">${escapeHTML(t('previewPlaceholderTitle', 'Preview will appear here...'))}</p>
      <p class="mt-1 text-xs text-zinc-600">${escapeHTML(t('previewPlaceholderSubtitle', 'Live voice, photos, videos or audio'))}</p>
    </div>`;
}

/**
 * Type-neutral preview renderer for images, videos, and audio clips
 * Includes proper object URL cleanup + HEIC handling + remove button
 */
function renderGenericMediaPreview(file, previewArea) {
  if (!previewArea || !file) return;

  if (previewArea.dataset.objectUrl) {
    URL.revokeObjectURL(previewArea.dataset.objectUrl);
    delete previewArea.dataset.objectUrl;
  }

  const objectUrl = URL.createObjectURL(file);
  previewArea.dataset.objectUrl = objectUrl;
  previewArea.classList.add('has-content');

  const type = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();
  const isHeic =
    type.includes('heic') ||
    type.includes('heif') ||
    /\.heic$|\.heif$/i.test(name);
  const sizeMB = (file.size / 1024 / 1024).toFixed(2);
  const safeName = escapeHTML(file.name || t('photoFallbackName', 'photo'));

  let mediaHtml = '';

  if (type.startsWith('image/') || isHeic || /\.(jpe?g|png|webp|gif)$/i.test(name)) {
    if (isHeic) {
      mediaHtml = `
        <div class="w-full max-w-sm text-center space-y-2">
          <p class="text-amber-300 text-xs font-medium">${escapeHTML(t('heicPhotoSelectedTitle', 'HEIC photo selected'))}</p>
          <p class="text-zinc-500 text-[11px] leading-relaxed">
            ${escapeHTML(t('heicPhotoSelectedDesc', 'Some phones cannot preview HEIC here. Publishing may still work after conversion on server/client. For best results, use JPEG from Camera or “Duplicate as JPEG” in Photos.'))}
          </p>
          <p class="text-zinc-400 text-xs truncate">${safeName} · ${escapeHTML(sizeMB)} MB</p>
        </div>`;
    } else {
      mediaHtml = `<img src="${objectUrl}" class="max-h-48 rounded-xl object-cover border border-zinc-700 mx-auto" alt="${escapeHTML(t('mediaPreviewAlt', 'Media preview'))}">`;
    }
  } else if (type.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(name)) {
    mediaHtml = `<video src="${objectUrl}" controls playsinline webkit-playsinline preload="metadata"
      class="max-h-48 rounded-xl w-full object-cover border border-zinc-700"></video>`;
  } else if (type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|webm)$/i.test(name)) {
    mediaHtml = `<audio src="${objectUrl}" controls preload="metadata" class="w-full mt-2"></audio>`;
  } else {
    const fileLabel = escapeHTML(file.name || t('attachedFallbackName', 'attached'));
    mediaHtml = `<div class="text-xs text-zinc-400 p-2">${escapeHTML(t('fileSizeSummary', 'File: {name} ({size} MB)', { name: fileLabel, size: (file.size / 1024 / 1024).toFixed(1) }))}</div>`;
  }

  previewArea.innerHTML = `
    <div class="relative w-full flex flex-col items-center gap-2">
      ${mediaHtml}
      <button type="button" id="removeMediaBtn"
        class="absolute top-0 right-0 z-10 flex h-11 w-11 items-center justify-center rounded-full bg-red-600 text-white shadow-lg active:scale-95"
        aria-label="${escapeHTML(t('removeMediaAria', 'Remove media'))}">✕</button>
    </div>`;

  const removeBtn = document.getElementById('removeMediaBtn');
  if (removeBtn) {
    removeBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearAllMediaStates();
      renderEmptyPreviewPlaceholder(previewArea);
      previewArea.classList.remove('has-content');
      delete previewArea.dataset.objectUrl;
      window.dispatchEvent(new CustomEvent('media-changed'));
      showToast(t('mediaRemovedToast', 'Media removed'), 'info');
    };
  }
}

/**
 * Helper to fully reset all media states and UI
 */
function clearAllMediaStates() {
  clearAllMedia();
  ['media-input', 'photoInput', 'videoInput', 'audioInput', 'media-file-input', 'mediaFileInput']
    .forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
  clearMediaQuotaBadge();
  clearMediaOriginClaimUI();
}

// ======================================================
// UPDATED: Distinct Media Handlers (Safe Version)
// ======================================================

/**
 * Distinct handler for Image/Photo Selection
 */
export async function handleImageSelectAction(event) {
  const previewArea = document.getElementById('preview-area') || document.getElementById('media-preview');
  const file = event.target?.files?.[0];
  if (!file) return;

  setImageFile(file);
  renderMediaTrustBadge(null, file, { provenance: 'standard_image' });

  try {
    showToast(t('processingPhotoPayloadToast', 'Processing photo payload...'), 'info');
    renderGenericMediaPreview(file, previewArea);
    renderMediaOriginClaimUI();
    showToast(t('photoReadyToast', 'Photo ready for submission'), 'success');
    window.dispatchEvent(new CustomEvent('media-changed'));
  } catch (err) {
    console.error('Image processing error:', err);
    showToast(t('photoProcessingFailedToast', 'Photo processing failed'), 'error');
    clearAllMedia();
  }
}

/**
 * Distinct handler for Video Selection
 */
export async function handleVideoSelectAction(event) {
    const previewArea = document.getElementById('preview-area') || document.getElementById('media-preview');
    const file = event.target?.files?.[0];
    if (!file) return;

    clearAllMediaStates();
    showToast(t('validatingVideoToast', 'Validating video authenticity & size rules...'), 'info');

    const validationResult = await validateVideoFile(file);
    if (!validationResult.valid) {
        event.target.value = '';
        showVideoPolicyModal(validationResult.message);
        return;
    }

    let syntheticInfo = null;
    try {
        syntheticInfo = await calculateSyntheticScoreFromMetadata(file);
    } catch (err) {
        console.warn('Synthetic score calculation failed (non-blocking):', err);
    }

    const enrichedValidation = {
        ...validationResult,
        syntheticScore: syntheticInfo?.score ?? null,
        syntheticAdvisory: syntheticInfo?.advisory ?? null
    };

    const costInfo = await calculateVideoUploadCost(file);
    renderMediaTrustBadge(costInfo, file, enrichedValidation);

    if (costInfo.blocked) {
        showToast(costInfo.reason, 'error');
        event.target.value = '';
        clearMediaQuotaBadge();
        return;
    }

    if (!costInfo.isFree) {
        const paidOrAgreed = await triggerOveragePaymentModal(costInfo.feeUSD, costInfo.reason);
        if (!paidOrAgreed) {
            showToast(t('videoUploadCanceledToast', 'Video upload canceled.'), 'warning');
            event.target.value = '';
            clearMediaQuotaBadge();
            return;
        }
    }

    setVideoFile(file);

    try {
        renderGenericMediaPreview(file, previewArea);
        renderMediaOriginClaimUI();
        window.activeSubmissionDraft = window.activeSubmissionDraft || {};
        window.activeSubmissionDraft.mediaMetadata = {
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type,
            duration: validationResult.duration || 0,
            provenance: validationResult.provenance,
            editorDetected: validationResult.editorDetected,
            detectedSignatures: validationResult.detectedSignatures,
            syntheticScore: enrichedValidation.syntheticScore,
            syntheticAdvisory: enrichedValidation.syntheticAdvisory
        };
        showToast(t('videoReadyToast', 'Video ready for submission'), 'success');
        window.dispatchEvent(new CustomEvent('media-changed'));
    } catch (err) {
        console.error('Video preview error:', err);
        showToast(t('videoPreviewFailedToast', 'Video preview failed'), 'error');
        clearAllMedia();
    }
}
/**
 * Distinct handler for Audio Selection (file upload only)
 * Live voice recording is owned 100% by media.js
 */
export async function handleAudioSelectAction(event) {
  const previewArea = document.getElementById('preview-area') || document.getElementById('media-preview');
  const file = event.target?.files?.[0];
  if (!file) return;

  const mime = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();
  const looksAudio =
    mime.startsWith('audio/') ||
    /\.(mp3|m4a|wav|ogg|webm|aac|mpeg)$/i.test(name);

  if (!looksAudio) {
    showToast(t('selectAudioFileErrorToast', 'Please select an audio file'), 'error');
    event.target.value = '';
    return;
  }

  if (file.size > 15 * 1024 * 1024) {
    showToast(t('audioTooLargeErrorToast', 'Audio file too large (max 15 MB)'), 'error');
    event.target.value = '';
    return;
  }

  setAudioFile(file, 'uploaded_audio');
  renderGenericMediaPreview(file, previewArea);
  renderMediaOriginClaimUI();
  showToast(t('uploadedAudioReadyToast', 'Uploaded audio ready'), 'success');
  window.dispatchEvent(new CustomEvent('media-changed'));
}

// ======================================================
// COMPACT COMPOSER EXPAND / COLLAPSE (Facebook-style)
// ======================================================

/**
 * Expand the compact status box into the full composer
 */
export function expandComposer() {
  const collapsed = document.getElementById('composer-collapsed');
  const expanded  = document.getElementById('composer-expanded');
  if (!collapsed || !expanded) return;

  collapsed.classList.add('hidden');
  expanded.classList.remove('hidden');

  setTimeout(() => {
    const input = document.getElementById('mainInput');
    if (!input) return;
    input.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      input.focus({ preventScroll: true });
      try {
        const len = input.value.length;
        input.setSelectionRange(len, len);
      } catch (_) {}
    });
  }, 50);
}

/**
 * Collapse back to the low-profile status box
 */
export function collapseComposer() {
  const collapsed = document.getElementById('composer-collapsed');
  const expanded  = document.getElementById('composer-expanded');
  if (!collapsed || !expanded) return;

  expanded.classList.add('hidden');
  collapsed.classList.remove('hidden');
}

window.expandComposer  = expandComposer;
window.collapseComposer = collapseComposer;

/**
 * Field Note / Citizen style toggle + role chips
 */
function initFieldNoteUI() {
  const styleBtns = document.querySelectorAll('.posting-style-btn');
  const panel = document.getElementById('field-note-panel');
  const titleEl = document.getElementById('composer-title');
  const subtitleEl = document.getElementById('composer-subtitle');
  const roleInput = document.getElementById('field-note-role');
  const roleChips = document.querySelectorAll('.role-chip');

  if (!styleBtns.length || !panel) {
    console.warn('[composer] Field Note UI elements not found');
    return;
  }

  styleBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      styleBtns.forEach(b => {
        b.classList.remove('active', 'bg-emerald-500/20', 'text-emerald-400');
        b.classList.add('bg-zinc-900', 'text-zinc-300');
      });

      btn.classList.add('active', 'bg-emerald-500/20', 'text-emerald-400');
      btn.classList.remove('bg-zinc-900', 'text-zinc-300');

      currentPostingStyle = btn.dataset.style;
      window.currentPostingStyle = currentPostingStyle;

      if (currentPostingStyle === 'field-note') {
        panel.classList.remove('hidden');
        if (titleEl) titleEl.textContent = t('shareFieldNoteTitle', 'Share a Field Note');
        if (subtitleEl) subtitleEl.textContent = t('shareFieldNoteSubtitle', 'Still fully sealed • Optional role & organisation');
      } else {
        panel.classList.add('hidden');
        if (titleEl) titleEl.textContent = t('speakAsCitizenBtn', 'Speak as a Citizen');
        if (subtitleEl) subtitleEl.textContent = t('speakAsCitizenSubtitle', 'Your report will be sealed and added to the permanent public record');
        selectedRole = null;
        if (roleInput) roleInput.value = '';
        roleChips.forEach(c => {
          c.classList.remove('border-sky-500', 'text-sky-300', 'bg-sky-500/10');
        });
      }
    });
  });

  roleChips.forEach(chip => {
    chip.addEventListener('click', () => {
      roleChips.forEach(c => {
        c.classList.remove('border-sky-500', 'text-sky-300', 'bg-sky-500/10');
      });
      chip.classList.add('border-sky-500', 'text-sky-300', 'bg-sky-500/10');
      selectedRole = chip.dataset.role;
      if (roleInput) {
        roleInput.value = selectedRole === 'Other' ? '' : selectedRole;
      }
    });
  });

  if (roleInput) {
    roleInput.addEventListener('input', () => {
      selectedRole = roleInput.value.trim() || null;
      roleChips.forEach(c => {
        c.classList.remove('border-sky-500', 'text-sky-300', 'bg-sky-500/10');
      });
    });
  }
}

// ====================== INIT COMPOSER ======================
export function initComposer() {
  const root = document.getElementById('composer-form') ||
               document.getElementById('testimonyForm') ||
               document.getElementById('public-square') ||
               document.body;

  if (root.dataset.composerInitialized === 'true') {
    console.log('[composer] Already initialized – skipping');
    if (typeof initFieldNoteUI === 'function') {
      initFieldNoteUI();
    }
    return;
  }
  root.dataset.composerInitialized = 'true';

  if (typeof collapseComposer === 'function') {
    collapseComposer();
  }

  root.addEventListener('click', (e) => {
    if (e.target.closest('#btn-photo, [data-action="photo"]')) {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById('photoInput')?.click();
      return;
    }

    if (e.target.closest('#btn-video, [data-action="video"]')) {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById('videoInput')?.click();
      return;
    }

    if (e.target.closest('#btn-upload-audio, [data-action="upload-audio"]')) {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById('audioInput')?.click();
      return;
    }

    if (e.target.closest('#postButton, #submitBtn')) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof handleComposerSubmit === 'function') {
        handleComposerSubmit(e);
      } else if (typeof window.publishTestimony === 'function') {
        window.publishTestimony();
      }
    }
  });

  const photoInput = document.getElementById('photoInput') || document.getElementById('media-input');
  if (photoInput && !photoInput.dataset.listenerAttached) {
    photoInput.dataset.listenerAttached = 'true';
    photoInput.addEventListener('change', handleImageSelectAction);
  }

  const videoInput = document.getElementById('videoInput');
  if (videoInput && !videoInput.dataset.listenerAttached) {
    videoInput.dataset.listenerAttached = 'true';
    videoInput.addEventListener('change', handleVideoSelectAction);
  }

  const audioInput = document.getElementById('audioInput');
  if (audioInput && !audioInput.dataset.listenerAttached) {
    audioInput.dataset.listenerAttached = 'true';
    audioInput.addEventListener('change', handleAudioSelectAction);
  }

  const postingStyleSelect = document.getElementById('postingStyleSelect');
  if (postingStyleSelect && !postingStyleSelect.dataset.listenerAttached) {
    postingStyleSelect.dataset.listenerAttached = 'true';
    postingStyleSelect.addEventListener('change', () => {
      if (typeof syncPostingStyleUI === 'function') {
        syncPostingStyleUI();
      }
    });

    postingStyleSelect.value = 'citizen';
    if (typeof syncPostingStyleUI === 'function') {
      syncPostingStyleUI();
    }
  }

  const boldBox = document.getElementById('post-as-bold');
    if (boldBox) boldBox.checked = false;
  const boldNotice = document.getElementById('bold-identity-notice');
  if (boldBox && boldNotice && !boldBox.dataset.listenerAttached) {
    boldBox.dataset.listenerAttached = 'true';
    const syncBoldNotice = () => {
      boldNotice.textContent = boldBox.checked
        ? 'Your real display name will appear on this report.'
        : 'Your name is hidden. Public will see your @username or “Anonymous Witness”.';
    };
    syncBoldNotice();
    boldBox.addEventListener('change', syncBoldNotice);
  }

  const bodyInput = document.getElementById('mainInput');
  if (bodyInput && !bodyInput.dataset.aiListenerAttached) {
    bodyInput.dataset.aiListenerAttached = 'true';
    bodyInput.addEventListener('input', (e) => {
      const text = e.target.value.trim();
      if (text.length < 30 || text === lastAnalyzedText) {
        clearTimeout(aiAnalysisDebounceTimer);
        if (text.length < 30 && typeof clearAiFeedback === 'function') clearAiFeedback();
        return;
      }
      clearTimeout(aiAnalysisDebounceTimer);
      aiAnalysisDebounceTimer = setTimeout(() => {
        lastAnalyzedText = text;
        if (typeof runRealtimeAiAnalysis === 'function') {
          runRealtimeAiAnalysis(text);
        }
      }, 900);
    });
  }

  if (typeof initFieldNoteUI === 'function') {
    initFieldNoteUI();
  }

  if (typeof window.initComposerLiveState === 'function') {
    window.initComposerLiveState();
  }
   if (typeof initFieldNoteUI === 'function') {
    initFieldNoteUI();
  }

  if (typeof window.initComposerLiveState === 'function') {
    window.initComposerLiveState();
  }

  window.addEventListener('languageChanged', () => {
    applyTranslations();
  });

  console.log('✅ Composer initialized (media handlers isolated, voice left to media.js)');
}


  window.addEventListener('languageChanged', () => {
    applyTranslations();
  });

  console.log('✅ Composer initialized (media handlers isolated, voice left to media.js)');
}
/**
 * Executes background AI analysis on composer text input
 */
async function runRealtimeAiAnalysis(text) {
    const feedbackBox = ensureAiFeedbackContainer();
    try {
        feedbackBox.innerHTML = `
            <div class="flex items-center gap-2 text-xs text-zinc-400">
                <span class="inline-block w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
                ${escapeHTML(t('analyzingContentAiText', 'Analyzing content with AI...'))}
            </div>`;
        feedbackBox.classList.remove('hidden');

        const [analysis, category] = await Promise.all([
            analyzeReportContent(text),
            classifyCategory(text)
        ]);

        const categorySelect = document.getElementById('categorySelect') ||
                                document.getElementById('testimonyCategory');
        if (categorySelect && (categorySelect.value === 'General' || !categorySelect.value)) {
            const matchOption = Array.from(categorySelect.options).find(
                opt => opt.value.toLowerCase() === category.toLowerCase() ||
                       opt.text.toLowerCase().includes(category.toLowerCase())
            );
            if (matchOption) {
                categorySelect.value = matchOption.value;
            }
        }

        const channelToggle = document.getElementById('channelToggle') ||
                            document.getElementById('isWitnessVoice');
        const targetFeedSelect = document.getElementById('targetFeedSelect');
        if (analysis?.severity === 'High' || analysis?.urgency === 'High') {
            if (targetFeedSelect) targetFeedSelect.value = 'witness_voice';
            if (channelToggle) channelToggle.checked = true;
        }

        renderAiFeedback(feedbackBox, analysis, category);
    } catch (err) {
        console.warn("Real-time AI analysis failed:", err);
        feedbackBox.className = 'mt-3 p-3 rounded-xl border border-zinc-700 bg-zinc-900/80 text-zinc-400 text-xs';
        feedbackBox.innerHTML = `
            <div class="flex items-center gap-2">
                <span aria-hidden="true">🤖</span>
                <span>${escapeHTML(t('aiAnalysisUnavailableText', 'AI analysis temporarily unavailable'))}</span>
            </div>`;
        feedbackBox.classList.remove('hidden');
    }
}

function ensureAiFeedbackContainer() {
    let box = document.getElementById('composer-ai-feedback');
    if (!box) {
        box = document.createElement('div');
        box.id = 'composer-ai-feedback';
        box.className = 'mt-3 p-3 rounded-xl border text-xs transition-all duration-300 hidden';
        const bodyInput = document.getElementById('mainInput') ||
                          document.getElementById('postBody') ||
                          document.getElementById('testimonyBody');
        if (bodyInput && bodyInput.parentNode) {
            bodyInput.parentNode.insertBefore(box, bodyInput.nextSibling);
        }
    }
    return box;
}

function renderAiFeedback(container, analysis, category) {
  if (!analysis) {
    container.classList.add('hidden');
    return;
  }

  const isFlagged = analysis.isToxic || analysis.flagged;
  if (isFlagged) {
    const reasonText = analysis.reason || t('contentSafetyWarningDefault', 'This content may violate community safety standards. Please review before publishing.');
    container.className = 'mt-3 p-3 rounded-xl border border-red-500/30 bg-red-950/20 text-red-300 text-xs';
    container.innerHTML = `
      <div class="flex items-center gap-2 font-semibold text-red-400 mb-1">
        <span aria-hidden="true">⚠️</span> ${escapeHTML(t('contentNeedsAttentionTitle', 'Content needs attention'))}
      </div>
      <p>${escapeHTML(reasonText)}</p>
    `;
  } else {
    const safeCategory = escapeHTML(category || t('categoryGeneralLabel', 'General'));
    const urgencyBadge = analysis.urgency === 'High'
      ? escapeHTML(t('highUrgencyBadge', '🔥 High urgency'))
      : escapeHTML(t('normalPriorityBadge', 'Normal priority'));
    container.className = 'mt-3 p-3 rounded-xl border border-emerald-500/30 bg-emerald-950/20 text-emerald-300 text-xs';
    container.innerHTML = `
      <div class="flex items-center justify-between flex-wrap gap-2">
        <span class="flex items-center gap-1.5 font-medium">
          <span aria-hidden="true">✨</span> ${escapeHTML(t('autoTaggedPrefix', 'Auto-tagged'))}: <strong class="text-white">${safeCategory}</strong>
        </span>
        <span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30">
          ${urgencyBadge}
        </span>
      </div>
      ${analysis.summary ? `<p class="mt-1.5 text-zinc-400 text-[11px] leading-relaxed">${escapeHTML(analysis.summary)}</p>` : ''}
    `;
  }
  container.classList.remove('hidden');
}

/**
 * Strengthen handleComposerSubmit success path
 */
async function handleComposerSubmit(e) {
  if (e?.preventDefault) e.preventDefault();
  if (e?.stopImmediatePropagation) e.stopImmediatePropagation();
  if (isSubmitting) return;

  isSubmitting = true;
  const submitBtn = document.getElementById('postButton');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.classList.add('opacity-60', 'cursor-not-allowed');
  }

  try {
    window.activeSubmissionDraft = window.activeSubmissionDraft || {};
    window.activeSubmissionDraft.mediaOriginClaim = getSelectedMediaOriginClaim();

    if (typeof window.publishTestimony !== 'function') {
      throw new Error(t('publishEngineNotLoadedError', 'Publish engine not loaded. Refresh the page.'));
    }
    await window.publishTestimony();
    clearAiFeedback();
  } catch (err) {
    console.error('[composer] Publish failed:', err);
    showToast(err.message || t('publishFailedRetryToast', 'Failed to publish. Please try again.'), 'error');
  } finally {
    isSubmitting = false;
    if (submitBtn && !window.__isPublishing) {
      submitBtn.disabled = false;
      submitBtn.classList.remove('opacity-60', 'cursor-not-allowed');
    }
  }
}

/**
 * Reset form UI + collapse the composer back to compact state
 */
export function resetForm() {
  const form = document.getElementById('composer-form') || document.getElementById('testimonyForm');
  const headlineInput = document.getElementById('headlineInput') ||
                        document.getElementById('testimonyHeadline') ||
                        document.getElementById('testimonyTitle') ||
                        document.getElementById('postHeadline');
  const bodyInput = document.getElementById('mainInput') ||
                    document.getElementById('postBody') ||
                    document.getElementById('testimonyBody');
  const anonymousCheckbox = document.getElementById('post-anonymously') ||
                            document.getElementById('isAnonymous');
  const trustedOnly = document.getElementById('postToTrustedCircleOnly');

  if (form) form.reset();
  if (headlineInput) headlineInput.value = '';
  if (bodyInput) bodyInput.value = '';
  if (anonymousCheckbox) anonymousCheckbox.checked = false;
  if (trustedOnly) trustedOnly.checked = false;

  clearAllMediaStates();
  window.activeSubmissionDraft = {};
  clearAiFeedback();
  lastAnalyzedText = '';

  collapseComposer();
}

export function clearComposer() {
  resetForm();
  const charCount = document.getElementById('char-count');
  if (charCount) charCount.textContent = '0 / 3000';
}

window.clearComposer = clearComposer;
