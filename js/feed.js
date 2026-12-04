// js/feed.js - Public Square Feed with Search, Filtering & Dynamic Interactivity
import {
    collection,
    query,
    where,
    orderBy,
    onSnapshot,
    limit,
    doc,
    getDoc,
    updateDoc,
    increment,
    deleteDoc,
    serverTimestamp,
    runTransaction
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";
import { getFunctions, httpsCallable } from
  "https://www.gstatic.com/firebasejs/11.0.0/firebase-functions.js";
import { renderDownloadPackButton } from './evidence-ui.js';
import { buildFullPackFromTestimony, downloadEvidencePack } from './evidence-pack.js';
import { db, auth } from './firebase-config.js?v=2';
import { showToast, escapeHTML } from './utils.js';
import { renderTierCircle, renderFieldNoteBadge } from './ui-components.js';
import { hasStewardAccess, canCorroborate } from './tier.js';
import { toggleReaction, syncReactionButtonState } from './reactions.js';
import { applyPostDoorDecorations } from './door-ui.js';
import { state } from './app-state.js';
import { openCommentModal } from './comments.js';
import {
    submitCorroboration,
    getCorroborationScoreFromDoc,
    renderCorroborationUI
} from './corroboration.js';
import { translateTestimony } from './ai-services.js';
import { renderEmptySquare } from './empty-square.js';
import { applyTranslations, t } from './i18n.js';

let activeFeedListener = null;
let allPostsCache = [];
let currentChannel = 'citizen-talk';
let searchDebounceTimer = null;
let isStewardUserCache = false;
let currentSortMode = 'newest'; // 'newest' | 'best'

function showNewPostsBanner(count) {
  document.getElementById('new-posts-banner')?.remove();

  const banner = document.createElement('div');
  banner.id = 'new-posts-banner';
  banner.className = 'fixed top-20 left-1/2 z-[90] -translate-x-1/2 cursor-pointer rounded-full border border-emerald-500/40 bg-emerald-500 px-5 py-2.5 text-sm font-bold text-black shadow-lg shadow-emerald-500/30 transition hover:bg-emerald-400 active:scale-95';
  const label = count > 1
    ? t('newReportsBannerPlural', '↑ {count} new reports — tap to view', { count })
    : t('newReportsBannerSingular', '↑ {count} new report — tap to view', { count });
  banner.textContent = label;
  banner.onclick = () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    banner.remove();
    applySearchAndFilter(
      document.getElementById('testimonies-feed') ||
      document.getElementById('feed-container')
    );
  };
  document.body.appendChild(banner);

  setTimeout(() => banner.remove(), 12000);
}

/**
 * Returns a quiet relative time string (e.g. "2h ago", "3d ago")
 */
function timeAgo(date) {
  if (!date) return '';
  const d = date.toDate ? date.toDate() : new Date(date);
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);

  if (seconds < 60) return t('justNowLabel', 'just now');
  if (seconds < 3600) return t('minutesAgoLabel', '{m}m ago', { m: Math.floor(seconds / 60) });
  if (seconds < 86400) return t('hoursAgoLabel', '{h}h ago', { h: Math.floor(seconds / 3600) });
  if (seconds < 2592000) return t('daysAgoLabel', '{d}d ago', { d: Math.floor(seconds / 86400) });
  return d.toLocaleDateString();
}

// ========== SHARE HELPERS (High-value platforms) ==========
function openShareMenu(shareUrl, title, text) {
    document.getElementById('vw-share-menu')?.remove();

    const menu = document.createElement('div');
    menu.id = 'vw-share-menu';
    menu.className = 'fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 p-4';
    menu.innerHTML = `
        <div class="w-full max-w-sm rounded-2xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl">
            <div class="mb-4 flex items-center justify-between">
                <h3 class="text-base font-semibold text-white">${escapeHTML(t('shareReportModalTitle', 'Share this report'))}</h3>
                <button type="button" data-share-close
                        aria-label="${escapeHTML(t('closeModalAria', 'Close modal'))}"
                        class="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white transition">
                    ✕
                </button>
            </div>

            <div class="grid grid-cols-2 gap-3">
                <button type="button" data-share="copy"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">🔗</span>
                    <span>${escapeHTML(t('copyLinkBtn', 'Copy link'))}</span>
                </button>

                <button type="button" data-share="whatsapp"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">💬</span>
                    <span>${escapeHTML(t('shareWhatsAppLabel', 'WhatsApp'))}</span>
                </button>

                <button type="button" data-share="twitter"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">𝕏</span>
                    <span>${escapeHTML(t('shareTwitterLabel', 'Twitter / X'))}</span>
                </button>

                <button type="button" data-share="facebook"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">📘</span>
                    <span>${escapeHTML(t('shareFacebookLabel', 'Facebook'))}</span>
                </button>

                <button type="button" data-share="telegram"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">✈️</span>
                    <span>${escapeHTML(t('shareTelegramLabel', 'Telegram'))}</span>
                </button>

                <button type="button" data-share="linkedin"
                        class="flex flex-col items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-emerald-500/50 hover:bg-zinc-800 transition">
                    <span class="text-xl" aria-hidden="true">💼</span>
                    <span>${escapeHTML(t('shareLinkedInLabel', 'LinkedIn'))}</span>
                </button>
            </div>

            <p class="mt-4 truncate rounded-lg bg-zinc-950 px-3 py-2 text-xs text-zinc-500" title="${escapeHTML(shareUrl)}">
                ${escapeHTML(shareUrl)}
            </p>
        </div>
    `;

    document.body.appendChild(menu);

    menu.addEventListener('click', (e) => {
        if (e.target === menu || e.target.closest('[data-share-close]')) {
            menu.remove();
        }
    });

    menu.querySelectorAll('[data-share]').forEach(btn => {
        btn.addEventListener('click', async () => {
            const type = btn.getAttribute('data-share');
            menu.remove();

            if (type === 'copy') {
                await copyToClipboard(shareUrl);
                return;
            }

            const encodedUrl = encodeURIComponent(shareUrl);
            const encodedTitle = encodeURIComponent(title || text || '');

            const urls = {
                whatsapp: `https://wa.me/?text=${encodedTitle}%20${encodedUrl}`,
                twitter:  `https://twitter.com/intent/tweet?url=${encodedUrl}&text=${encodedTitle}`,
                facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
                telegram: `https://t.me/share/url?url=${encodedUrl}&text=${encodedTitle}`,
                linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`
            };

            if (urls[type]) {
                window.open(urls[type], '_blank', 'noopener,noreferrer');
            }
        });
    });
}

async function copyToClipboard(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const temp = document.createElement('input');
            temp.value = text;
            temp.setAttribute('readonly', '');
            temp.style.position = 'absolute';
            temp.style.left = '-9999px';
            document.body.appendChild(temp);
            temp.select();
            document.execCommand('copy');
            document.body.removeChild(temp);
        }
        showToast(t('linkCopiedToast', 'Link copied to clipboard'), 'success');
    } catch (err) {
        console.warn('Clipboard failed:', err);
        showToast(t('copyLinkFailedToast', 'Could not copy link'), 'error');
    }
}

/**
 * Returns the quiet "Edited · 2h ago" label if the post was edited
 */
function getEditedLabel(data) {
  if (!data.editedAt) return '';
  return `<span class="text-[11px] text-zinc-500 ml-1.5">${escapeHTML(t('editedAgoPrefix', '· Edited'))} ${escapeHTML(timeAgo(data.editedAt))}</span>`;
}

/**
 * Checks and caches the user's steward status to prevent unhandled promises in sync renderers.
 */
async function syncStewardPermission() {
    try {
        isStewardUserCache = await hasStewardAccess();
    } catch {
        isStewardUserCache = false;
    }
}

/**
 * Initializes the feed listener
 * @param {Firestore} dbInstance
 * @param {string} channelType - 'citizen-talk' or 'witness-voice'
 */
export async function initFeed(dbInstance = db, channelType = 'citizen-talk') {
    currentChannel = channelType;
    const feedContainer =
        document.getElementById('testimonies-feed') ||
        document.getElementById('feed-container') ||
        document.querySelector('#public-square #testimonies-feed');
    if (!feedContainer) {
        console.warn('Feed container not found');
        return;
    }
    await syncStewardPermission();
    if (typeof activeFeedListener === 'function') {
        activeFeedListener();
        activeFeedListener = null;
    }
    ensureSearchAndFilterUI(feedContainer);

    feedContainer.innerHTML = `
    <div class="text-center py-16 text-zinc-500" id="feed-loading">
        <div class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent"></div>
        <p class="text-sm">${escapeHTML(t('loadingReportsFromSquare', 'Loading reports from the Square...'))}</p>
    </div>`;

    if (!window.__vwFeedLangBound) {
        window.__vwFeedLangBound = true;
        window.addEventListener('languageChanged', () => {
            applyTranslations();
            const container =
                document.getElementById('testimonies-feed') ||
                document.getElementById('feed-container');
            if (container) applySearchAndFilter(container);
        });
    }

    window.addEventListener('feed-set-sort', (e) => {
        const sort = e.detail?.sort;
        if (!sort) return;
        const btn = document.querySelector(`#sortBtnGroup .sort-btn[data-sort="${sort}"]`);
        btn?.click();
    });

    if (!feedContainer.dataset.listenerAttached) {
        feedContainer.dataset.listenerAttached = 'true';
        feedContainer.addEventListener('click', async (e) => {
            const btn = e.target.closest('button[data-action]');
            if (!btn || btn.disabled) return;

            const action = btn.getAttribute('data-action');
            const id = btn.getAttribute('data-id');

            if (action === 'toggle-translate') {
                const box = document.getElementById(`translate-box-${id}`);
                if (box) box.classList.toggle('hidden');
                return;
            }

            if (action === 'toggle-more') {
                const textEl = document.getElementById(`post-text-${id}`);
                if (!textEl) return;
                const expanded = textEl.getAttribute('data-expanded') === 'true';
                const full = textEl.getAttribute('data-full') || '';
                const preview = textEl.getAttribute('data-preview') || '';
                if (expanded) {
                    textEl.textContent = preview;
                    textEl.setAttribute('data-expanded', 'false');
                    btn.textContent = t('readMoreBtn', 'Read more');
                } else {
                    textEl.textContent = full;
                    textEl.setAttribute('data-expanded', 'true');
                    btn.textContent = t('showLessBtn', 'Show less');
                }
                return;
            }

            const lockButton = action !== 'react' && action !== 'toggle-more' && action !== 'toggle-translate';
            if (lockButton) {
                btn.disabled = true;
                btn.classList.add('opacity-50', 'cursor-not-allowed');
            }

            try {
                if (action === 'like') {
                    if (typeof handleUpvote === 'function') await handleUpvote(id);
                    else console.warn('handleUpvote is not defined');
                } else if (action === 'react') {
                    const reactionType = btn.getAttribute('data-reaction') || 'respect';
                    if (typeof toggleReaction === 'function') {
                        await toggleReaction(id, reactionType, btn);
                    } else {
                        console.warn('toggleReaction is not defined');
                    }
                } else if (action === 'comment') {
                    if (typeof openCommentModal === 'function') await openCommentModal(id);
                    else console.warn('openCommentModal is not defined');
                } else if (action === 'download-pack') {
                    const post =
                        (typeof allPostsCache !== 'undefined' ? allPostsCache.find(p => p.id === id) : null) ||
                        window.__testimoniesCache?.[id] ||
                        { id };
                    try {
                        showToast(t('generatingEvidencePackToast', 'Generating cryptographic Evidence Pack…'), 'info');
                        const fullPack = await buildFullPackFromTestimony(post);
                        downloadEvidencePack(fullPack, id);
                        showToast(t('evidencePackDownloadedToast', '✅ Evidence Pack downloaded'), 'success');
                    } catch (err) {
                        console.error('[feed] Evidence Pack failed', err);
                        showToast(t('evidencePackFailedToast', 'Could not generate Evidence Pack'), 'error');
                    }
                } else if (action === 'report') {
                    if (typeof window.openReportModal === 'function') {
                        window.openReportModal(id);
                    } else if (typeof reportContent === 'function') {
                        try {
                            await reportContent(id, 'other');
                            showToast(t('reportSubmittedStewardsToast', 'Report submitted to Stewards.'), 'success');
                        } catch (err) {
                            console.error('Report action failed:', err);
                            showToast(t('reportSubmitFailedToast', 'Failed to submit report.'), 'error');
                        }
                    } else {
                        console.warn('reportContent / openReportModal not available yet');
                        showToast(t('reportUnavailableToast', 'Report feature is temporarily unavailable. Please try again later.'), 'info');
                    }
                } else if (action === 'share') {
                    try {
                        const post = (typeof allPostsCache !== 'undefined' ? allPostsCache : []).find(p => p.id === id);
                        const shareUrl = `${window.location.origin}/p/${encodeURIComponent(id)}`;
                        const title = post?.headline || post?.title || t('defaultTestimonyShareTitle', 'VocalWitness Testimony');
                        const text = post?.content
                            ? (post.content.length > 120 ? post.content.slice(0, 117) + '…' : post.content)
                            : t('defaultTestimonyShareText', 'Witness report shared via VocalWitness');

                        if (navigator.share && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
                            navigator.share({ title, text, url: shareUrl })
                                .then(() => showToast(t('sharedSuccessToast', 'Shared successfully'), 'success'))
                                .catch(err => {
                                    if (err?.name !== 'AbortError') {
                                        console.warn('Native share failed:', err);
                                        openShareMenu(shareUrl, title, text);
                                    }
                                });
                        } else {
                            openShareMenu(shareUrl, title, text);
                        }
                    } catch (err) {
                        if (err?.name !== 'AbortError') {
                            console.error('Share failed:', err);
                            showToast(t('shareLinkFailedToast', 'Failed to share testimony link'), 'error');
                        }
                    }
                } else if (action === 'pin') {
                    if (typeof handlePinPost === 'function') await handlePinPost(id);
                    else console.warn('handlePinPost is not defined');
                } else if (action === 'edit') {
                    if (typeof handleEditPost === 'function') await handleEditPost(id);
                    else console.warn('handleEditPost is not defined');
                } else if (action === 'hide') {
                    if (typeof handleHidePost === 'function') await handleHidePost(id, false);
                    else console.warn('handleHidePost is not defined');
                } else if (action === 'permanent-hide') {
                    if (typeof handleHidePost === 'function') await handleHidePost(id, true);
                    else console.warn('handleHidePost is not defined');
                } else if (action === 'menu') {
                    if (typeof showPostMenu === 'function') showPostMenu(id);
                    else console.warn('showPostMenu is not defined');
                } else if (action === 'corroborate') {
                    if (typeof handleCorroborate === 'function') await handleCorroborate(id, btn);
                    else console.warn('handleCorroborate is not defined');
                } else if (action === 'execute-translate') {
                    if (typeof handleTranslateAction === 'function') await handleTranslateAction(id, btn);
                    else console.warn('handleTranslateAction is not defined');
                }
            } catch (err) {
                console.error(`Action "${action}" failed:`, err);
                if (action !== 'share' && action !== 'corroborate') {
                    showToast(t('somethingWentWrongToast', 'Something went wrong. Please try again.'), 'error');
                }
            } finally {
                if (lockButton && (action !== 'corroborate' || !btn.classList.contains('cursor-default'))) {
                    btn.disabled = false;
                    btn.classList.remove('opacity-50', 'cursor-not-allowed');
                }
            }
        });
    }

     // Accept both old and new channel string variants
    const citizenChannels = ['citizen-talk', 'citizen_talk', 'citizen-circle'];
    const witnessChannels = ['witness-voice', 'witness_voice', 'witness-circle'];

    const channelFilter = currentChannel === 'witness-voice'
      ? witnessChannels
      : citizenChannels;

    const q = query(
        collection(db, 'testimonies'),
        where('channel', 'in', channelFilter),
        orderBy('createdAt', 'desc'),
        limit(50)
    );

    let previousIds = new Set();
    let isFirstSnapshot = true;

    activeFeedListener = onSnapshot(q, (snapshot) => {
        allPostsCache = [];

        if (snapshot.empty) {
            renderFilteredPosts([], feedContainer);
            previousIds = new Set();
            isFirstSnapshot = false;
            return;
        }

         snapshot.forEach((docSnap) => {
            const data = docSnap.data();

            // Skip hidden / removed / deleted
            if (
                data.moderationStatus === 'removed' ||
                data.isDeleted === true ||
                data.isPermanentlyHidden === true ||
                data.visibility === 'author_hidden' ||
                data.visibility === 'moderator_hidden'
            ) {
                return;
            }

            // Accept any common channel variant for the current tab
            const ch = (data.channel || data.feedVisibility || '').toString();
            const isCitizen = ['citizen-talk', 'citizen_talk', 'citizen-circle'].includes(ch);
            const isWitness = ['witness-voice', 'witness_voice', 'witness-circle'].includes(ch);

            if (
                (currentChannel === 'citizen-talk' && isCitizen) ||
                (currentChannel === 'witness-voice' && isWitness) ||
                !ch
            ) {
                allPostsCache.push({ id: docSnap.id, ...data });
            }
        });

        allPostsCache.sort((a, b) => {
            if (a.isPinned && !b.isPinned) return -1;
            if (!a.isPinned && b.isPinned) return 1;
            const timeA = a.createdAt?.toMillis
                ? a.createdAt.toMillis()
                : (a.timestamp?.toMillis
                    ? a.timestamp.toMillis()
                    : new Date(a.createdAt || a.timestamp || 0).getTime());
            const timeB = b.createdAt?.toMillis
                ? b.createdAt.toMillis()
                : (b.timestamp?.toMillis
                    ? b.timestamp.toMillis()
                    : new Date(b.createdAt || b.timestamp || 0).getTime());
            return timeB - timeA;
        });

        const currentIds = new Set(allPostsCache.map(p => p.id));
        let newCount = 0;
        if (!isFirstSnapshot) {
            currentIds.forEach(id => {
                if (!previousIds.has(id)) newCount++;
            });
        }
        previousIds = currentIds;
        isFirstSnapshot = false;

        applySearchAndFilter(feedContainer);

        if (newCount > 0) {
            const feedTop = feedContainer.getBoundingClientRect().top;
            const isNearTop = feedTop > -80 && window.scrollY < 200;

            if (!isNearTop) {
                showNewPostsBanner(newCount);
            } else {
                const firstCard = feedContainer.querySelector('[data-post-id]');
                if (firstCard) {
                    firstCard.classList.add('ring-2', 'ring-emerald-500/50');
                    setTimeout(() => {
                        firstCard.classList.remove('ring-2', 'ring-emerald-500/50');
                    }, 2500);
                }
            }
        }
    }, (error) => {
        console.error('Feed error:', error);
        feedContainer.innerHTML = `
            <div class="text-center py-8 text-red-400 bg-red-950/20 rounded-2xl border border-red-900/40">
                ${escapeHTML(t('failedLoadFeedItemsText', 'Failed to load feed items. Please refresh or try again later.'))}
            </div>`;
    });
}

function ensureSearchAndFilterUI(container) {
  let existingWrapper = document.getElementById('feed-controls-wrapper');
  if (existingWrapper) existingWrapper.remove();

  const wrapper = document.createElement('div');
  wrapper.id = 'feed-controls-wrapper';
  wrapper.className = 'mb-6 flex flex-col gap-3';

  wrapper.innerHTML = `
    <div class="flex flex-col sm:flex-row gap-3 items-center justify-between">
      <div class="relative w-full sm:w-72">
        <input type="text" id="feedSearchInput"
               placeholder="${escapeHTML(t('searchTestimoniesPlaceholder', '🔍 Search testimonies...'))}"
               class="w-full bg-zinc-900 border border-zinc-800 rounded-2xl px-4 py-2.5 text-sm text-zinc-100 focus:outline-none focus:border-emerald-500 transition">
      </div>

      <div class="flex gap-2 w-full sm:w-auto overflow-x-auto pb-1 sm:pb-0" id="filterBtnGroup">
        <button type="button" data-filter="all" data-active="true"
                class="filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition">
          ${escapeHTML(t('filterAllOption', 'All'))}
        </button>
        <button type="button" data-filter="verified" data-active="false"
                class="filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition">
          <span aria-hidden="true">🛡️</span> ${escapeHTML(t('filterCircleBtn', 'Circle'))}
        </button>
        <button type="button" data-filter="media" data-active="false"
                class="filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition">
          <span aria-hidden="true">📷</span> ${escapeHTML(t('filterMediaBtn', 'Media'))}
        </button>
        <button type="button" data-filter="corroborated" data-active="false"
                class="filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition">
          <span aria-hidden="true">👁️</span> ${escapeHTML(t('filterCorroboratedBtn', 'Corroborated'))}
        </button>
        <button type="button" data-filter="first_hand" data-active="false"
  class="filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition">
  👁️ First-hand
</button>
      </div>
    </div>

    <!-- Newest / Best toggle -->
    <div class="flex items-center gap-2" id="sortBtnGroup">
      <span class="text-xs text-zinc-500 mr-1">${escapeHTML(t('sortByLabel', 'Sort:'))}</span>
      <button type="button" data-sort="newest" data-active="true"
              class="sort-btn px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition">
        ${escapeHTML(t('sortNewestBtn', 'Newest'))}
      </button>
      <button type="button" data-sort="best" data-active="false"
              class="sort-btn px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition">
        ${escapeHTML(t('sortBestBtn', 'Best'))}
      </button>
    </div>
  `;

  if (container.parentNode) {
    container.parentNode.insertBefore(wrapper, container);
  }

  // Search
  const searchInput = document.getElementById('feedSearchInput');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        applySearchAndFilter(container);
      }, 250);
    });
  }

  // Filter buttons
  const filterBtns = wrapper.querySelectorAll('.filter-btn');
  filterBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      filterBtns.forEach(b => {
        b.setAttribute('data-active', 'false');
        b.className = "filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition";
      });
      const target = e.currentTarget;
      target.setAttribute('data-active', 'true');
      target.className = "filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition";
      applySearchAndFilter(container);
    });
  });

  // Sort buttons (Newest / Best)
  const sortBtns = wrapper.querySelectorAll('.sort-btn');
  sortBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      sortBtns.forEach(b => {
        b.setAttribute('data-active', 'false');
        b.className = "sort-btn px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition";
      });
      const target = e.currentTarget;
      target.setAttribute('data-active', 'true');
      target.className = "sort-btn px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition";

      currentSortMode = target.getAttribute('data-sort') || 'newest';
      applySearchAndFilter(container);
    });
  });
}


function scorePost(post) {
    let s = 0;
    const hasMedia = !!(post.imageUrl || post.audioUrl || post.videoUrl);
    const corr = Number(post.corroborationCount || post.corroborationScore || 0);
    const tier = String(post.authorTier || '').toLowerCase();
    const sealed = !!(
        post.packCoreHash ||
        post.forensicHash ||
        post.evidencePack ||
        post.imageHash ||
        post.audioHash ||
        post.videoHash ||
        post.bodyHash
    );
    const phoneCircle = !!(
        post.authorPhoneVerified === true ||
        tier === 'citizen_circle' ||
        tier === 'witness_circle' ||
        tier === 'citizen-circle' ||
        tier === 'witness-circle'
    );
    const isGenesis = post.genesis === true;

    if (post.isPinned) s += 200;
    if (sealed) s += 40;
    if (hasMedia) s += 80;

    // Provenance / observation (missing fields = neutral, old posts OK)
    const claim = String(post.mediaOriginClaim || '').toLowerCase();
    const obs = String(post.observationType || '').toLowerCase();

    if (claim === 'filmed_by_me') s += 40;
    else if (claim === 'received' || claim === 'unknown') s -= 25;
    else if (claim === 'synthetic') s -= 50;

    if (obs === 'first_hand') s += 30;
    else if (obs === 'field_note') s += 15;
    else if (obs === 'secondary' || obs === 'test') s -= 40;

    if (corr >= 1) s += 50 + Math.min(corr, 10) * 5;
    if (phoneCircle) s += 35;
    if (tier && tier !== 'citizen' && tier !== 'unverified') s += 20;
    if (isGenesis) s -= 30;

    const timeVal =
        (post.createdAt && typeof post.createdAt.toMillis === 'function'
            ? post.createdAt.toMillis()
            : post.createdAt?.seconds
                ? post.createdAt.seconds * 1000
                : 0) || 0;
    if (timeVal) {
        const ageHours = (Date.now() - timeVal) / 3.6e6;
        s += Math.max(0, 25 - Math.min(ageHours, 25));
    }

    return s;
}

function postTimeMs(post) {
    if (post.createdAt && typeof post.createdAt.toMillis === 'function') {
        return post.createdAt.toMillis();
    }
    if (post.createdAt?.seconds) return post.createdAt.seconds * 1000;
    if (post.timestamp?.toMillis) return post.timestamp.toMillis();
    return 0;
}

function applySearchAndFilter(container) {
    const searchInput = document.getElementById('feedSearchInput');
    const queryText = searchInput ? searchInput.value.toLowerCase().trim() : '';

    const activeFilterBtn = document.querySelector('#filterBtnGroup .filter-btn[data-active="true"]');
    const filterType = activeFilterBtn ? activeFilterBtn.getAttribute('data-filter') : 'all';

    const filtered = allPostsCache.filter((post) => {
        if (
            post.moderationStatus === 'removed' ||
            post.isDeleted === true ||
            post.isHidden === true ||
            post.isPermanentlyHidden === true ||
            post.visibility === 'author_hidden' ||
            post.visibility === 'moderator_hidden'
        ) {
            return false;
        }

        const matchesSearch =
            !queryText ||
            (post.headline && post.headline.toLowerCase().includes(queryText)) ||
            (post.title && post.title.toLowerCase().includes(queryText)) ||
            (post.content && post.content.toLowerCase().includes(queryText)) ||
            (post.author && post.author.toLowerCase().includes(queryText)) ||
            (post.authorId && post.authorId.toLowerCase().includes(queryText));

        if (!matchesSearch) return false;

        if (filterType === 'verified') {
            const tierVal = String(post.authorTier || '').toLowerCase();
            return (
                post.authorPhoneVerified === true ||
                tierVal === 'citizen_circle' ||
                tierVal === 'citizen-circle' ||
                tierVal === 'witness_circle' ||
                tierVal === 'witness-circle' ||
                post.zkVerified === true
            );
        }
        if (filterType === 'media') {
            return !!(post.imageUrl || post.audioUrl || post.videoUrl);
        }
        if (filterType === 'corroborated') {
            return (post.corroborationCount || 0) >= 1;
        }
        // NEW — First-hand filter
        if (filterType === 'first_hand') {
            const claim = String(post.mediaOriginClaim || '').toLowerCase();
            const obs = String(post.observationType || '').toLowerCase();
            const hasMedia = !!(post.imageUrl || post.audioUrl || post.videoUrl);
            return (
                obs === 'first_hand' ||
                (claim === 'filmed_by_me' && hasMedia)
            );
        }

        return true;
    });

    // Default = Newest first (pinned still win). Quality score only as secondary.
    filtered.sort((a, b) => {
        // 1. Pinned always stay on top
        if (a.isPinned && !b.isPinned) return -1;
        if (!a.isPinned && b.isPinned) return 1;

        if (currentSortMode === 'best') {
            // Best mode → quality score first, then newest
            const scoreDiff = scorePost(b) - scorePost(a);
            if (scoreDiff !== 0) return scoreDiff;
            return postTimeMs(b) - postTimeMs(a);
        }

        // Default (Newest mode) → newest first, quality only as tie-breaker
        const timeDiff = postTimeMs(b) - postTimeMs(a);
        if (timeDiff !== 0) return timeDiff;
        return scorePost(b) - scorePost(a);
    });

    renderFilteredPosts(filtered, container);
}

window.applySearchAndFilter = applySearchAndFilter;

const SQUARE_PROMPTS = [
    {
        labelKey: 'promptPowerOutageLabel',
        label: 'Power outage',
        textKey: 'promptPowerOutageText',
        text: 'Power outage in [area] started around [time]. Light not restored as of [time].',
    },
    {
        labelKey: 'promptWaterBoreholeLabel',
        label: 'Water / borehole',
        textKey: 'promptWaterBoreholeText',
        text: 'Water scarcity in [area]. Borehole/tap has been dry for [days]. Residents queuing at [place].',
    },
    {
        labelKey: 'promptTrafficBreakdownLabel',
        label: 'Traffic / breakdown',
        textKey: 'promptTrafficBreakdownText',
        text: 'Heavy traffic on [road] near [landmark] due to [reason]. Drivers advised to use alternative routes.',
    },
    {
        labelKey: 'promptCheckpointRoadLabel',
        label: 'Checkpoint / road',
        textKey: 'promptCheckpointRoadText',
        text: 'Police/checkpoint at [junction] is active this evening. Drivers being stopped for routine checks.',
    },
    {
        labelKey: 'promptMarketShortageLabel',
        label: 'Market / shortage',
        textKey: 'promptMarketShortageText',
        text: 'At [market], [item] is scarce / price is about [amount]. Observed [time/date].',
    },
];

window.addEventListener('data-saver-changed', () => {
  const el = document.getElementById('testimonies-feed') || document.getElementById('feed-container');
  if (el && typeof applySearchAndFilter === 'function') applySearchAndFilter(el);
});

function fillComposerFromPrompt(text) {
    const input = document.getElementById('mainInput');
    if (input) {
        input.value = text;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    if (typeof showToast === 'function') {
        showToast(t('editBracketsThenPublishToast', 'Edit the [brackets], then Publish Report'), 'info');
    }
}

function renderPromptButtonsHTML() {
    return SQUARE_PROMPTS.map(
        (p, i) => `
      <button type="button" data-square-prompt="${i}"
        class="rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:border-emerald-500/50 hover:text-white transition">
        ${escapeHTML(t(p.labelKey, p.label))}
      </button>`
    ).join('');
}

function wirePromptButtons(root) {
    if (!root) return;
    root.querySelectorAll('[data-square-prompt]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const p = SQUARE_PROMPTS[Number(btn.getAttribute('data-square-prompt'))];
            if (p) fillComposerFromPrompt(t(p.textKey, p.text));
        });
    });
}

function buildPromptStripEl() {
    const wrap = document.createElement('div');
    wrap.id = 'square-prompt-strip';
    wrap.className = 'mb-4 rounded-2xl border border-emerald-500/25 bg-zinc-900/60 p-4';
    wrap.innerHTML = `
    <p class="text-sm font-semibold text-white mb-1">${escapeHTML(t('beNextSealedReportTitle', 'Be the next sealed report'))}</p>
    <p class="text-xs text-zinc-400 mb-3">${escapeHTML(t('oneTapPromptsSubtitle', 'One-tap prompts — edit facts, then seal & publish.'))}</p>
    <div class="flex flex-wrap gap-2">
      ${renderPromptButtonsHTML()}
    </div>`;
    wirePromptButtons(wrap);
    return wrap;
}
function renderFilteredPosts(posts, container) {
    const feedContainer =
        container ||
        document.getElementById('testimonies-feed') ||
        document.getElementById('feed-container') ||
        document.getElementById('feedContainer');

    if (!feedContainer) return;

    feedContainer.innerHTML = '';

    const searchInput = document.getElementById('feedSearchInput');
    const hasSearch = searchInput && searchInput.value.trim().length > 0;
    const activeFilterBtn = document.querySelector('#filterBtnGroup .filter-btn[data-active="true"]');
    const filterType = activeFilterBtn ? activeFilterBtn.getAttribute('data-filter') : 'all';

    if (posts.length === 0) {
        const isFiltered = hasSearch || (filterType && filterType !== 'all');

        if (isFiltered) {
            feedContainer.innerHTML = `
                <div class="rounded-3xl border border-dashed border-zinc-700 bg-zinc-900/40 px-6 py-14 text-center">
                    <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-zinc-800 text-2xl" aria-hidden="true">🔍</div>
                    <h4 class="text-lg font-semibold text-white">${escapeHTML(t('noMatchingReportsTitle', 'No matching reports found'))}</h4>
                    <p class="mx-auto mt-2 max-w-sm text-sm text-zinc-400">
                        ${escapeHTML(t('noMatchingReportsDesc', 'Try different keywords or clear your filters to see more reports.'))}
                    </p>
                    <button type="button" id="clear-feed-filters-btn"
                            class="mt-6 inline-flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-5 py-2.5 text-sm font-medium text-zinc-200 transition hover:bg-zinc-700">
                        ${escapeHTML(t('clearSearchAndFiltersBtn', 'Clear search & filters'))}
                    </button>
                </div>`;
            const clearBtn = document.getElementById('clear-feed-filters-btn');
            if (clearBtn) {
                clearBtn.onclick = () => {
                    const input = document.getElementById('feedSearchInput');
                    if (input) input.value = '';
                    document.querySelectorAll('#filterBtnGroup .filter-btn').forEach((btn) => {
                        btn.setAttribute('data-active', 'false');
                        btn.className =
                            'filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-zinc-400 border border-zinc-800 hover:text-white transition';
                    });
                    const allBtn = document.querySelector('#filterBtnGroup .filter-btn[data-filter="all"]');
                    if (allBtn) {
                        allBtn.setAttribute('data-active', 'true');
                        allBtn.className =
                            'filter-btn px-4 py-2 rounded-xl text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 transition';
                    }
                    applySearchAndFilter(document.getElementById('testimonies-feed'));
                };
            }
        } else {
            const isZk =
                window.currentUserData?.zkVerified === true ||
                window.currentUserData?.tier === 'witness_circle';

            feedContainer.innerHTML = `
                <div id="empty-feed-state" class="rounded-3xl border border-dashed border-emerald-500/30 bg-zinc-900/50 px-6 py-16 text-center">
                    <div class="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-500/10 text-3xl" aria-hidden="true">🗣️</div>
                    <h4 class="text-xl font-bold text-white">${escapeHTML(t('squareReadyForReportsTitle', 'The Square is ready for sealed reports'))}</h4>
                    <p class="mx-auto mt-3 max-w-md text-sm leading-relaxed text-zinc-400">
                        ${escapeHTML(t('squareReadyForReportsDesc', 'Genesis markers hold the ledger open. Be among the first citizens to publish a real sealed report. Media and seal cannot be quietly changed after publish.'))}
                    </p>
                    <div class="mt-6 flex flex-wrap justify-center gap-2">
                      ${renderPromptButtonsHTML()}
                    </div>
                    <div class="mt-8 flex flex-col sm:flex-row items-center justify-center gap-3">
                        <button type="button" id="empty-speak-citizen-btn"
                                class="inline-flex items-center gap-2 rounded-2xl bg-emerald-500 px-6 py-3.5 text-sm font-bold text-black shadow-lg shadow-emerald-500/25 transition hover:bg-emerald-400 active:scale-[0.98]">
                            ${escapeHTML(t('speakAsCitizenBtn', 'Speak as a Citizen'))}
                        </button>
                        ${
                          isZk
                            ? `<button type="button" id="empty-witness-voice-btn"
                                class="inline-flex items-center gap-2 rounded-2xl border border-amber-500/50 bg-amber-950/40 px-6 py-3.5 text-sm font-semibold text-amber-300 transition hover:bg-amber-900/40">
                                <span aria-hidden="true">🔬</span> ${escapeHTML(t('publishWitnessVoiceBtn', 'Publish Witness Voice'))}
                              </button>`
                            : ''
                        }
                    </div>
                    <p class="mt-5 text-xs text-zinc-500">${escapeHTML(t('liveVoiceStrongerWeightNote', 'Live voice carries stronger weight as evidence'))}</p>
                </div>`;

            wirePromptButtons(feedContainer);
            document.getElementById('empty-speak-citizen-btn')?.addEventListener('click', () => {
                document.getElementById('mainInput')?.focus();
                document.getElementById('btn-voice')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
            document.getElementById('empty-witness-voice-btn')?.addEventListener('click', () => {
                if (typeof window.switchTab === 'function') window.switchTab('witness');
            });
        }
        return;
    }

    if (!hasSearch && filterType === 'all' && posts.length > 0 && posts.length < 8) {
        feedContainer.appendChild(buildPromptStripEl());
    }

    posts.forEach((post) => renderSinglePostDOM(post.id, post, feedContainer));
}

function renderSinglePostDOM(id, data, container) {
    const dataSaverOn = localStorage.getItem('vw_data_saver') === 'true';

    const currentUser = auth.currentUser || state.currentUser;
    const isOwner = currentUser && currentUser.uid === data.authorId;

    const postEl = document.createElement('div');
    postEl.className = 'post-card group relative mb-5 rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-5 transition-all duration-200 hover:border-emerald-500/30 hover:bg-zinc-900/80 sm:p-6';
    postEl.setAttribute('data-post-id', id);
    postEl.setAttribute('data-testid', 'feed-card');

    const preferredTitle = (data.headline && data.headline.trim() !== '')
        ? data.headline
        : data.title;
    const headline = preferredTitle && preferredTitle.trim() !== ''
        ? preferredTitle
        : (data.content
            ? (data.content.length > 80 ? data.content.slice(0, 80) + '...' : data.content)
            : t('untitledWitnessReportLabel', 'Untitled Witness Report'));

    const pinnedBadge = data.isPinned
        ? `<span class="bg-amber-500/20 text-amber-400 border border-amber-500/30 text-[10px] px-2.5 py-0.5 rounded-full font-medium flex items-center gap-1"><span aria-hidden="true">📌</span> ${escapeHTML(t('pinnedBadgeLabel', 'Pinned'))}</span>`
        : '';

    let trustBadgesHTML = '';

    const isSealed = !!(
        data.packCoreHash ||
        data.forensicHash ||
        data.evidencePack ||
        data.imageHash ||
        data.audioHash ||
        data.videoHash ||
        data.bodyHash
    );
    if (isSealed) {
        trustBadgesHTML += `
        <span class="bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('sealedBadgeTooltip', 'Cryptographically sealed. Proves bits did not change after publish — not real-world truth.'))}">
          <span aria-hidden="true">🛡️</span> ${escapeHTML(t('sealedBadgeLabel', 'Sealed'))}
        </span>`;
    }

    if (data.audioUrl || data.videoUrl || data.imageUrl) {
        const kindKey = data.audioUrl ? 'mediaKindVoice' : data.videoUrl ? 'mediaKindVideo' : 'mediaKindPhoto';
        const kindFallback = data.audioUrl ? 'Voice' : data.videoUrl ? 'Video' : 'Photo';
        const kindLabel = t(kindKey, kindFallback);
        trustBadgesHTML += `
        <span class="bg-sky-500/10 text-sky-300 border border-sky-500/25 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('includesMediaEvidenceTooltip', 'Includes {kind} evidence', { kind: kindLabel.toLowerCase() }))}">
          <span aria-hidden="true">📷</span> ${escapeHTML(kindLabel)}
        </span>`;
    }

    const corrCountBadge = Number(data.corroborationCount || 0);
    if (corrCountBadge >= 1) {
        trustBadgesHTML += `
        <span class="bg-amber-500/10 text-amber-300 border border-amber-500/30 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('corroboratedBadgeTooltip', 'Others marked I witnessed this'))}">
          <span aria-hidden="true">👁️</span> ${escapeHTML(t('corroboratedBadgeLabel', 'Corroborated'))}${corrCountBadge > 1 ? ` · ${corrCountBadge}` : ''}
        </span>`;
    }

    const tier = String(data.authorTier || '').toLowerCase();
    const phoneOk =
      data.authorPhoneVerified === true ||
      tier === 'citizen_circle' ||
      tier === 'citizen-circle';
    const isWitness =
      tier === 'witness_circle' ||
      tier === 'witness-circle' ||
      data.zkVerified === true;

    if (isWitness) {
      trustBadgesHTML += `
        <span class="bg-violet-500/10 text-violet-300 border border-violet-500/30 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('witnessCircleTooltip', 'Witness Circle — higher trust path'))}">
          <span aria-hidden="true">🔐</span> ${escapeHTML(t('visibilityWitnessCircleLabel', 'Witness Circle'))}
        </span>`;
    } else if (phoneOk) {
      trustBadgesHTML += `
        <span class="bg-sky-500/10 text-sky-300 border border-sky-500/25 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('citizenCircleTooltip', 'Phone-verified Citizen Circle'))}">
          <span aria-hidden="true">📱</span> ${escapeHTML(t('visibilityCitizenCircleLabel', 'Citizen Circle'))}
        </span>`;
    } else {
      trustBadgesHTML += `
        <span class="bg-zinc-800 text-zinc-400 border border-zinc-700 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="${escapeHTML(t('citizenAccountTooltip', 'Standard Citizen account'))}">
          <span aria-hidden="true">👤</span> ${escapeHTML(t('citizenTierBadge', 'Citizen'))}
        </span>`;
    }

   if (data.postingStyle === 'field-note') {
        if (typeof renderFieldNoteBadge === 'function') {
            trustBadgesHTML += renderFieldNoteBadge(data);
        } else {
            const role = data.fieldNoteRole ? String(data.fieldNoteRole).trim() : '';
            const org = data.fieldNoteOrg ? String(data.fieldNoteOrg).trim() : '';
            const title = [role, org].filter(Boolean).join(' · ') || t('fieldNoteLabel', 'Field Note');
            trustBadgesHTML += `
                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold
                             bg-sky-500/10 text-sky-400 border border-sky-500/30"
                      title="${escapeHTML(title)}">
                    <span aria-hidden="true">📋</span> ${escapeHTML(t('fieldNoteLabel', 'Field Note'))}
                </span>`;
        }
    }

    const claim = String(
        data.mediaOriginClaim || data.originType || data.provenanceType || ''
    ).toLowerCase();
    const obs = String(data.observationType || '').toLowerCase();

    const isSynthetic =
        claim === 'synthetic' ||
        claim === 'synthetic-ai' ||
        data.isSynthetic === true ||
        data.aiGenerated === true ||
        (data.syntheticScore != null && Number(data.syntheticScore) >= 70);

    // Origin claim badges (missing fields = no badge, old posts OK)
    if (claim === 'filmed_by_me') {
        trustBadgesHTML += `
        <span class="bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Direct capture claimed by author">
          <span aria-hidden="true">📸</span> Direct capture
        </span>`;
    } else if (claim === 'received') {
        trustBadgesHTML += `
        <span class="bg-amber-500/10 text-amber-400 border border-amber-500/30 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Media was received / forwarded">
          <span aria-hidden="true">📨</span> Received
        </span>`;
    } else if (claim === 'unknown') {
        trustBadgesHTML += `
        <span class="bg-zinc-800 text-zinc-400 border border-zinc-700 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Origin unknown">
          <span aria-hidden="true">❓</span> Unknown origin
        </span>`;
    }

    if (isSynthetic) {
        trustBadgesHTML += `
        <span class="bg-amber-500/10 text-amber-300 border border-amber-500/30 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
            title="${escapeHTML(t('syntheticAdvisoryTooltip', 'Synthetic / AI-assisted advisory'))}"><span aria-hidden="true">🤖</span> ${escapeHTML(t('advisoryBadgeLabel', 'Advisory'))}</span>`;
    }

    // Observation type badges (missing fields = no badge, old posts OK)
    if (obs === 'first_hand') {
        trustBadgesHTML += `
        <span class="bg-zinc-800 text-zinc-300 border border-zinc-700 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Author marked this as first-hand">
          First-hand
        </span>`;
    } else if (obs === 'secondary') {
        trustBadgesHTML += `
        <span class="bg-zinc-800 text-zinc-400 border border-zinc-700 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Secondary / news-style context">
          Secondary
        </span>`;
    } else if (obs === 'test') {
        trustBadgesHTML += `
        <span class="bg-zinc-800 text-zinc-500 border border-zinc-700 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
              title="Test / QA post">
          Test
        </span>`;
    }

    const trustContainer = trustBadgesHTML
        ? `<div class="flex flex-wrap gap-1 mt-1">${trustBadgesHTML}</div>`
        : '';

    const reactions = data.reactions || { respect: 0, truth: 0, solidarity: 0, impact: 0 };
    const hasPack = Boolean(
        data.evidencePack ||
        data.packCoreHash ||
        data.imageHash ||
        data.audioHash ||
        data.videoHash ||
        data.forensicHash
    );

    let mediaHTML = '';
    if (data.videoUrl) {
        mediaHTML = `
            <div class="mt-5 rounded-2xl overflow-hidden border border-zinc-700 bg-black">
                <video controls playsinline
                       class="w-full object-cover ${dataSaverOn ? 'max-h-56' : 'max-h-96'}"
                       preload="${dataSaverOn ? 'none' : 'metadata'}"
                       src="${escapeHTML(data.videoUrl)}"></video>
            </div>`;
    } else if (data.imageUrl) {
        const unavailableText = escapeHTML(t('mediaUnavailableText', 'Media unavailable'));
        mediaHTML = `
            <div class="mt-5 rounded-2xl overflow-hidden border border-zinc-700 bg-black">
              <img src="${escapeHTML(data.imageUrl)}"
                   class="w-full max-h-96 object-cover"
                   alt="${escapeHTML(t('evidenceImageAlt', 'Evidence'))}"
                   loading="lazy"
                   onerror="this.parentElement.innerHTML='<div class=\\'p-6 text-center text-zinc-500 text-sm\\'>${unavailableText}</div>'">
            </div>`;
    } else if (data.audioUrl) {
        let safeAudioUrl = data.audioUrl;
        if (!safeAudioUrl.includes('alt=media')) {
            safeAudioUrl += safeAudioUrl.includes('?') ? '&alt=media' : '?alt=media';
        }
        mediaHTML = `
            <div class="mt-5 bg-zinc-900 rounded-2xl p-4 border border-zinc-700">
                <audio controls preload="metadata" class="w-full" crossorigin="anonymous">
                    <source src="${escapeHTML(safeAudioUrl)}" type="audio/webm">
                    <source src="${escapeHTML(safeAudioUrl)}" type="audio/ogg">
                    ${escapeHTML(t('audioNotSupportedText', 'Your browser does not support the audio element.'))}
                </audio>
            </div>`;
    }

    let formattedDate = t('justNowCapitalized', 'Just now');
    if (data.createdAt?.toDate) formattedDate = data.createdAt.toDate().toLocaleString();
    else if (data.createdAt) formattedDate = new Date(data.createdAt).toLocaleString();

    const authorDisplayName = escapeHTML(
        data.author || t('citizenTierBadge', 'Citizen')
    );
    
    let ownerControlsHTML = '';
    if (isOwner) {
        ownerControlsHTML = `
            <button type="button" data-action="edit" data-id="${escapeHTML(id)}" title="${escapeHTML(t('editReportTitle', 'Edit Report'))}"
                    class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-emerald-400 transition text-xs">
              ✏️
            </button>
            <button type="button" data-action="hide" data-id="${escapeHTML(id)}" title="${escapeHTML(t('hideFromSquareTitle', 'Hide from Square'))}"
                    class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-amber-400 transition text-xs">
              👁️‍🗨️
            </button>
            <button type="button" data-action="permanent-hide" data-id="${escapeHTML(id)}" title="${escapeHTML(t('permanentlyHideTitle', 'Permanently Hide'))}"
                    class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-red-400 transition text-xs">
              🔒
            </button>
        `;
    } else if (typeof isStewardUserCache !== 'undefined' && isStewardUserCache) {
        ownerControlsHTML = `
            <button type="button" data-action="hide" data-id="${escapeHTML(id)}" title="${escapeHTML(t('hideStewardTitle', 'Hide (Steward)'))}"
                    class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-amber-400 transition text-xs">
              👁️‍🗨️
            </button>
        `;
    }

    const corrCount = data.corroborationCount || 0;
    const corrScoreHTML = corrCount > 0
        ? `<span class="corr-score text-[11px] text-emerald-400/90 font-medium tracking-tight">
               ${escapeHTML(
                 corrCount === 1
                   ? t('witnessedByCitizenSingular', 'Witnessed by {count} Citizen', { count: corrCount })
                   : t('witnessedByCitizenPlural', 'Witnessed by {count} Citizens', { count: corrCount })
               )}
           </span>`
        : '';

    postEl.innerHTML = `
      <!-- Header -->
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-center gap-3 min-w-0">
          ${typeof renderTierCircle === 'function'
            ? renderTierCircle(data.authorTier || 'citizen', data.reputation || 0)
            : '<div class="flex h-10 w-10 items-center justify-center rounded-full bg-zinc-800 text-lg" aria-hidden="true">👤</div>'}

          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <p class="font-semibold text-zinc-100 truncate">${authorDisplayName}</p>
              ${pinnedBadge}
            </div>
            <p class="text-xs text-zinc-500 mt-0.5">
              ${escapeHTML(formattedDate)}${typeof getEditedLabel === 'function' ? getEditedLabel(data) : ''}
            </p>
          </div>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" data-action="pin" data-id="${escapeHTML(id)}" title="${escapeHTML(t('pinPostTitle', 'Pin Post'))}"
                  class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-amber-400 transition">
            📌
          </button>
          ${ownerControlsHTML}
          <button type="button" data-action="menu" data-id="${escapeHTML(id)}" aria-label="${escapeHTML(t('postOptionsAria', 'Post options'))}"
                  class="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-white transition text-lg leading-none">
            ⋯
          </button>
        </div>
      </div>

      <!-- Trust Badges -->
      ${trustContainer ? `
        <div class="mt-3 flex flex-wrap gap-1.5">
          ${trustBadgesHTML}
        </div>
      ` : ''}
      // First-hand badge
const obs = String(data.observationType || '').toLowerCase();
const claim = String(data.mediaOriginClaim || '').toLowerCase();
const isFirstHand = obs === 'first_hand' || (claim === 'filmed_by_me' && (data.imageUrl || data.videoUrl || data.audioUrl));

if (isFirstHand) {
  trustBadgesHTML += `
    <span class="bg-emerald-600/15 text-emerald-300 border border-emerald-500/40 text-[10px] px-2 py-0.5 rounded flex items-center gap-1"
          title="Marked as first-hand observation by the author">
      <span aria-hidden="true">👁️</span> First-hand
    </span>`;
}

      <!-- Title -->
      <h3 class="mt-4 text-lg font-bold text-white leading-snug">
        ${escapeHTML(headline)}
      </h3>

      <!-- Content -->
      ${(() => {
          const rawBody = String(data.content || data.text || data.body || '');
          const LIMIT = 280;
          const needsMore = rawBody.length > LIMIT;
          const preview = needsMore
              ? rawBody.slice(0, LIMIT).replace(/\s+\S*$/, '') + '…'
              : rawBody;

          if (!rawBody) return '';

          return `
          <div class="mt-2">
            <p id="post-text-${escapeHTML(id)}"
               class="text-sm text-zinc-300 leading-relaxed whitespace-pre-line"
               data-full="${escapeHTML(rawBody).replace(/"/g, '&quot;')}"
               data-preview="${escapeHTML(preview).replace(/"/g, '&quot;')}"
               data-expanded="false">
              ${escapeHTML(preview)}
            </p>
            ${needsMore ? `
              <button type="button"
                      data-action="toggle-more"
                      data-id="${escapeHTML(id)}"
                      class="mt-1.5 text-xs font-medium text-emerald-400 hover:text-emerald-300 transition">
                ${escapeHTML(t('readMoreBtn', 'Read more'))}
              </button>
            ` : ''}
          </div>`;
      })()}

      <!-- Media -->
      ${mediaHTML}

      <!-- Translation Box -->
      <div id="translate-box-${escapeHTML(id)}" class="mt-4 hidden rounded-xl border border-zinc-800 bg-zinc-950 p-3">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <select id="lang-select-${escapeHTML(id)}"
                  class="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 focus:border-emerald-500 focus:outline-none sm:w-auto">
            <option value="English">English</option>
            <option value="Pidgin">Nigerian Pidgin</option>
            <option value="Hausa">Hausa</option>
            <option value="Yoruba">Yorùbá</option>
            <option value="Igbo">Igbo</option>
            <option value="Swahili">Swahili</option>
            <option value="French">French</option>
            <option value="Spanish">Spanish</option>
            <option value="Portuguese">Portuguese</option>
            <option value="Arabic">Arabic</option>
          </select>
          <button type="button" data-action="execute-translate" data-id="${escapeHTML(id)}"
                  class="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-medium text-white transition hover:bg-emerald-500">
            ${escapeHTML(t('translateTextBtn', 'Translate Text'))}
          </button>
        </div>
      </div>

      <div id="translated-result-${escapeHTML(id)}"
           class="mt-3 hidden rounded-xl border border-emerald-500/20 bg-emerald-950/30 p-3 text-xs leading-relaxed text-emerald-300">
      </div>

      <!-- Action Bar -->
      <div class="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-action="react" data-id="${escapeHTML(id)}" data-reaction="respect"
                  class="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800">
            <span aria-hidden="true">👍</span> <span>${reactions.respect || 0}</span>
          </button>

          <button type="button" data-action="react" data-id="${escapeHTML(id)}" data-reaction="truth"
                  class="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800">
            <span aria-hidden="true">💡</span> <span>${reactions.truth || 0}</span>
          </button>

          <button type="button" data-action="comment" data-id="${escapeHTML(id)}"
                  class="comment-trigger-btn flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800">
            <span aria-hidden="true">💬</span> <span>${data.commentsCount || 0}</span>
          </button>

          <button type="button" data-action="toggle-translate" data-id="${escapeHTML(id)}"
                  class="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 transition hover:bg-zinc-800">
            <span aria-hidden="true">🌐</span> ${escapeHTML(t('translateBtnLabel', 'Translate'))}
          </button>

          ${(() => {
              if (isOwner) {
                  return `
                    <button type="button" disabled
                            class="corroborate-btn flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-500 cursor-not-allowed"
                            title="${escapeHTML(t('ownReportCorroborateTooltip', 'You cannot corroborate your own report — only other witnesses can strengthen it'))}">
                      <span aria-hidden="true">👁️</span> ${escapeHTML(t('yourReportLabel', 'Your report'))}
                    </button>`;
              }
              return `
                <button type="button" data-action="corroborate" data-id="${escapeHTML(id)}"
                        class="corroborate-btn flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-600/15 px-3 py-1.5 text-xs font-medium text-emerald-400 transition hover:bg-emerald-600/25"
                        title="${escapeHTML(t('iSawThisTooTooltip', 'I saw this too'))}">
                  <span aria-hidden="true">👁️</span> ${escapeHTML(t('iWitnessedThisBtn', 'I witnessed this'))}
                </button>`;
          })()}

          ${corrScoreHTML}
        </div>

        <div class="flex items-center gap-4 text-xs">
          ${hasPack && typeof renderDownloadPackButton === 'function' ? renderDownloadPackButton(id) : ''}
          <button type="button" data-action="report" data-id="${escapeHTML(id)}" class="text-red-400/80 transition hover:text-red-400">
            ${escapeHTML(t('reportActionBtn', 'Report'))}
          </button>
          <button type="button" data-action="share" data-id="${escapeHTML(id)}" class="text-emerald-400 transition hover:text-emerald-300">
            ${escapeHTML(t('shareBtn', 'Share'))}
          </button>
        </div>
      </div>

      <div class="reply-input-area mt-3"></div>
    `;

    if (typeof syncReactionButtonState === 'function') {
      syncReactionButtonState(id, postEl);
    }

    if (typeof applyPostDoorDecorations === 'function') {
      applyPostDoorDecorations(postEl, data, currentUser);
    }

    container.appendChild(postEl);
}

/* ====================== AUTHOR ACTIONS (rules-safe) ====================== */

function createdAtMs(post) {
  if (!post?.createdAt) return 0;
  if (typeof post.createdAt.toMillis === 'function') return post.createdAt.toMillis();
  if (post.createdAt.seconds) return post.createdAt.seconds * 1000;
  const parsed = new Date(post.createdAt).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Soft-hide own post (author_hidden). permanent=true still only soft-hides — no hard delete. */
export async function handleHidePost(id, permanent = false) {
  const user = auth.currentUser;
  if (!user) {
    showToast(t('signInManageReportToast', 'Sign in to manage your report.'), 'error');
    return;
  }
  if (!id) return;

  try {
    const ref = doc(db, 'testimonies', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      showToast(t('reportNotFoundToast', 'Report not found.'), 'error');
      return;
    }
    const data = snap.data();
    if (data.authorId !== user.uid) {
      showToast(t('onlyHideOwnReportsToast', 'You can only hide your own reports.'), 'error');
      return;
    }

    await updateDoc(ref, {
      visibility: 'author_hidden',
      isDeleted: false,
      hiddenAt: serverTimestamp(),
      hiddenBy: user.uid,
      hiddenReason: permanent ? 'author_permanent_hide' : 'author_hide',
      updatedAt: serverTimestamp(),
    });

    showToast(
      permanent
        ? t('reportHiddenPermanentToast', 'Report hidden from feeds. Sealed record is preserved.')
        : t('reportHiddenStewardToast', 'Report hidden from feeds. You can ask a steward if you need it restored.'),
      'success'
    );
  } catch (err) {
    console.error('[feed] handleHidePost failed', err);
    showToast(err?.message || t('couldNotHideReportToast', 'Could not hide report.'), 'error');
  }
}

/** Text-only edit inside 30-minute correction window. Never changes media/hashes. */
export async function handleEditPost(id) {
  const user = auth.currentUser;
  if (!user) {
    showToast(t('signInToEditToast', 'Sign in to edit.'), 'error');
    return;
  }
  if (!id) return;

  try {
    const ref = doc(db, 'testimonies', id);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      showToast(t('reportNotFoundToast', 'Report not found.'), 'error');
      return;
    }
    const data = snap.data();
    if (data.authorId !== user.uid) {
      showToast(t('onlyEditOwnReportsToast', 'You can only edit your own reports.'), 'error');
      return;
    }

    const age = Date.now() - createdAtMs(data);
    const WINDOW_MS = 30 * 60 * 1000;
    if (age > WINDOW_MS) {
      showToast(t('editWindowExpiredToast', 'Text can only be edited within 30 minutes of publish.'), 'warning');
      return;
    }

    const current = data.content || '';
    const next = window.prompt(t('editReportTextPrompt', 'Edit report text (media and seal cannot change):'), current);
    if (next == null) return;

    const trimmed = String(next).trim();
    if (!trimmed) {
      showToast(t('textCannotBeEmptyToast', 'Text cannot be empty.'), 'error');
      return;
    }
    if (trimmed.length > 3000) {
      showToast(t('textTooLongToast', 'Text is too long (max 3000).'), 'error');
      return;
    }
    if (trimmed === current) {
      showToast(t('noChangesToast', 'No changes.'), 'info');
      return;
    }

    await updateDoc(ref, {
      content: trimmed,
      updatedAt: serverTimestamp(),
    });

    showToast(t('textUpdatedSealUnchangedToast', 'Text updated. Media and seal unchanged.'), 'success');
  } catch (err) {
    console.error('[feed] handleEditPost failed', err);
    showToast(err?.message || t('couldNotEditReportToast', 'Could not edit report.'), 'error');
  }
}

/** Pin is steward/admin only for now — safe no-op with clear message. */
export async function handlePinPost(id) {
  showToast(t('pinStewardOnlyToast', 'Pinning is limited to stewards for now.'), 'info');
}

/** Optional menu stub — avoids console noise. */
export function showPostMenu(id) {
  console.log('[feed] showPostMenu', id);
}

if (typeof window !== 'undefined') {
  window.handleEditPost = handleEditPost;
  window.handleHidePost = handleHidePost;
  window.handlePinPost = handlePinPost;
  window.showPostMenu = showPostMenu;
}
/**
 * Safe Public Square refresh – called after a successful publish.
 * Makes the new post appear near the top and clearly highlights it.
 */
window.refreshPublicSquare = async function ({
  prependId = null,
  channel = 'citizen-talk',
  highlight = true
} = {}) {
  try {
    const targetChannel = channel === 'witness-voice' ? 'witness-voice' : 'citizen-talk';

    // Force a clean re-init of the real-time listener
    if (typeof initFeed === 'function') {
      await initFeed(undefined, targetChannel);
    }

    // Strong "Just sealed" experience
    if (prependId) {
      // Try several times because the snapshot can take a moment
      const tryHighlight = (attempt = 1) => {
        const card = document.querySelector(`[data-post-id="${prependId}"]`);

        if (card) {
          // Scroll into view
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });

          // Strong visual highlight
          card.classList.add(
            'ring-2',
            'ring-emerald-400',
            'ring-offset-2',
            'ring-offset-zinc-950',
            'shadow-lg',
            'shadow-emerald-500/30'
          );

          // Temporary "Just sealed" badge
          if (!card.querySelector('.just-sealed-badge')) {
            const badge = document.createElement('div');
            badge.className = 'just-sealed-badge absolute -top-2 -right-2 z-10 rounded-full bg-emerald-500 px-2.5 py-1 text-[10px] font-bold text-black shadow-md';
            badge.textContent = 'Just sealed';
            card.style.position = 'relative';
            card.appendChild(badge);
          }

          // Remove highlight after a few seconds
          setTimeout(() => {
            card.classList.remove(
              'ring-2',
              'ring-emerald-400',
              'ring-offset-2',
              'ring-offset-zinc-950',
              'shadow-lg',
              'shadow-emerald-500/30'
            );
            card.querySelector('.just-sealed-badge')?.remove();
          }, 4500);
        } else if (attempt < 6) {
          // Retry a few times (every 400ms)
          setTimeout(() => tryHighlight(attempt + 1), 400);
        }
      };

      // Start trying after a short delay
      setTimeout(() => tryHighlight(1), 700);
    }

    console.log('[feed] refreshPublicSquare completed', { prependId, channel: targetChannel });
  } catch (err) {
    console.warn('[feed] refreshPublicSquare failed (non-fatal):', err);
    if (typeof initFeed === 'function') {
      initFeed(undefined, 'citizen-talk');
    }
  }
};
