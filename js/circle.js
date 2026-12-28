// js/circle.js - My Circle / Trusted Voices + Witness People Grid
// Batch 2: empty people grid + richer circleEmptyMessage + CTAs

import { db, auth } from './firebase-config.js';
import {
  doc,
  getDoc,
  updateDoc,
  arrayUnion,
  arrayRemove,
  collection,
  query,
  where,
  getDocs,
  limit
} from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js';
import { applyTranslations, t } from './i18n.js';
import { notifyFollow } from './notifications.js';

const CACHE_TTL_MS = 60_000; // 1 min

let _cache = {
  following: [],
  trusted: [],
  followers: [],
  loadedAt: 0,
  uid: null
};

let _lastWitnessFilter = 'all';

function currentUid() {
  return auth.currentUser?.uid || null;
}

/** Load following + trusted (+ optional followers) for the signed-in user */
export async function loadCircle(force = false) {
  const uid = currentUid();
  if (!uid) {
    _cache = { following: [], trusted: [], followers: [], loadedAt: 0, uid: null };
    return _cache;
  }

  const fresh = Date.now() - _cache.loadedAt < CACHE_TTL_MS && _cache.uid === uid;
  if (!force && fresh) return _cache;

  try {
    const snap = await getDoc(doc(db, 'users', uid));
    const data = snap.exists() ? snap.data() : {};

    _cache = {
      following: Array.isArray(data.following) ? data.following : [],
      trusted: Array.isArray(data.trusted) ? data.trusted : [],
      followers: Array.isArray(data.followers) ? data.followers : [],
      loadedAt: Date.now(),
      uid
    };
  } catch (e) {
    console.warn('[circle] loadCircle failed:', e);
    if (_cache.uid !== uid) {
      _cache = { following: [], trusted: [], followers: [], loadedAt: 0, uid };
    }
  }
  return _cache;
}

export function getCircleAuthorIds() {
  const set = new Set([..._cache.following, ..._cache.trusted]);
  return [...set];
}

export function getTrustedAuthorIds() {
  return [..._cache.trusted];
}

export function isInCircle(uid) {
  if (!uid) return false;
  return _cache.following.includes(uid) || _cache.trusted.includes(uid);
}

export function isTrusted(uid) {
  return !!uid && _cache.trusted.includes(uid);
}

export function hasCircle() {
  return getCircleAuthorIds().length > 0;
}

/**
 * Follow a user.
 * Own users/{uid}.following is required.
 * Target users/{target}.followers is best-effort (rules often block writing another user).
 */
export async function followUser(targetUid) {
  const uid = currentUid();
  if (!uid || !targetUid || uid === targetUid) return false;

  try {
    await updateDoc(doc(db, 'users', uid), {
      following: arrayUnion(targetUid)
    });
  } catch (e) {
    console.error('[circle] follow failed:', e);
    return false;
  }

  try {
    await updateDoc(doc(db, 'users', targetUid), {
      followers: arrayUnion(uid)
    });
  } catch (_) {
    /* rules may block; non-fatal */
  }
  try {
  await notifyFollow(targetUid, uid);
} catch (e) {
  console.warn('[circle] follow notification failed:', e);
}

  if (!_cache.following.includes(targetUid)) _cache.following.push(targetUid);
  return true;
}

/** Unfollow (+ drop from trusted if present) */
export async function unfollowUser(targetUid) {
  const uid = currentUid();
  if (!uid || !targetUid) return false;

  try {
    await updateDoc(doc(db, 'users', uid), {
      following: arrayRemove(targetUid),
      trusted: arrayRemove(targetUid)
    });
  } catch (e) {
    console.error('[circle] unfollow failed:', e);
    return false;
  }

  try {
    await updateDoc(doc(db, 'users', targetUid), {
      followers: arrayRemove(uid)
    });
  } catch (_) {}

  _cache.following = _cache.following.filter((id) => id !== targetUid);
  _cache.trusted = _cache.trusted.filter((id) => id !== targetUid);
  return true;
}

/** Mark as Trusted (ensures following first) */
export async function trustUser(targetUid) {
  const uid = currentUid();
  if (!uid || !targetUid || uid === targetUid) return false;

  if (!_cache.following.includes(targetUid)) {
    const ok = await followUser(targetUid);
    if (!ok) return false;
  }

  try {
    await updateDoc(doc(db, 'users', uid), {
      trusted: arrayUnion(targetUid)
    });
  } catch (e) {
    console.error('[circle] trust failed:', e);
    return false;
  }

  if (!_cache.trusted.includes(targetUid)) _cache.trusted.push(targetUid);
  return true;
}

export async function untrustUser(targetUid) {
  const uid = currentUid();
  if (!uid || !targetUid) return false;

  try {
    await updateDoc(doc(db, 'users', uid), {
      trusted: arrayRemove(targetUid)
    });
  } catch (e) {
    console.error('[circle] untrust failed:', e);
    return false;
  }

  _cache.trusted = _cache.trusted.filter((id) => id !== targetUid);
  return true;
}

export function circleEmptyMessage() {
  return t(
    'circleEmptyMessageText',
    'Follow voices you trust to build your high-signal feed. Find verified people on the Witness tab.'
  );
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * HTML for empty My Circle list (optional use by whoever paints #circle-list)
 */
export function circleEmptyHTML() {
  return `
    <div class="rounded-2xl border border-dashed border-zinc-700 bg-zinc-900/40 px-6 py-14 text-center">
      <p class="text-4xl mb-3" aria-hidden="true">👥</p>
      <p class="font-medium text-zinc-300">${escapeHtml(t('circleEmptyTitle', 'Your circle is empty'))}</p>
      <p class="mt-2 text-sm text-zinc-500 max-w-sm mx-auto">${escapeHtml(circleEmptyMessage())}</p>
      <div class="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
        <button type="button" id="circle-empty-witness"
          class="inline-flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm font-semibold text-amber-300 hover:bg-amber-500/20 active:scale-95">
          <span aria-hidden="true">🛡️</span> ${escapeHtml(t('findVerifiedVoicesBtn', 'Find verified voices'))}
        </button>
        <button type="button" id="circle-empty-phone"
          class="inline-flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-sm font-medium text-zinc-200 hover:bg-zinc-700 active:scale-95">
          <span aria-hidden="true">📱</span> ${escapeHtml(t('verifyPhoneBtn', 'Verify phone'))}
        </button>
      </div>
    </div>`;
}

export function wireCircleEmptyCTAs(root = document) {
  root.querySelector('#circle-empty-witness')?.addEventListener('click', () => {
    if (typeof window.switchTab === 'function') window.switchTab('witness');
  });
  root.querySelector('#circle-empty-phone')?.addEventListener('click', () => {
    const btn =
      document.getElementById('startPhoneVerificationBtn') ||
      document.getElementById('phone-verify-btn') ||
      document.querySelector('[data-action="phone-verify"]');
    if (btn) btn.click();
    else if (typeof window.showAuthModal === 'function' && !auth.currentUser) {
      window.showAuthModal();
    }
  });
}

/**
 * Paint #circle-list empty or with message. Call after loadCircle when list renderer is thin.
 */
export function renderCircleListEmpty() {
  const list = document.getElementById('circle-list');
  if (!list) return;
  list.innerHTML = circleEmptyHTML();
  wireCircleEmptyCTAs(list);
}

// ====================== WITNESS PEOPLE GRID ======================

function renderWitnessGrid(people) {
  const grid = document.getElementById('verified-witnesses-grid');
  if (!grid) return;

  if (people.length === 0) {
    grid.innerHTML = `
      <div class="col-span-full py-16 text-center text-zinc-500">
        <p class="text-4xl mb-3" aria-hidden="true">🛡️</p>
        <p class="font-medium text-zinc-300">${escapeHtml(t('noVerifiedVoicesFoundTitle', 'No verified voices found yet.'))}</p>
        <p class="text-sm mt-1 text-zinc-500">${escapeHtml(t('noVerifiedVoicesFoundSubtitle', 'Be the first to complete Higher Trust or phone verification.'))}</p>
        <div class="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
          <button type="button" id="people-empty-phone"
            class="inline-flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-sm font-semibold text-emerald-300 hover:bg-emerald-500/20 active:scale-95">
            <span aria-hidden="true">📱</span> ${escapeHtml(t('verifyPhoneCitizenCircleBtn', 'Verify phone → Citizen Circle'))}
          </button>
          <button type="button" id="people-empty-square"
            class="inline-flex items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-800 px-4 py-2.5 text-sm font-medium text-zinc-200 hover:bg-zinc-700 active:scale-95">
            <span aria-hidden="true">🗣️</span> ${escapeHtml(t('goToSquareBtn', 'Go to the Square'))}
          </button>
        </div>
      </div>`;

    document.getElementById('people-empty-phone')?.addEventListener('click', () => {
      const btn =
        document.getElementById('startPhoneVerificationBtn') ||
        document.getElementById('phone-verify-btn');
      if (btn) btn.click();
      else if (typeof window.showAuthModal === 'function' && !auth.currentUser) {
        window.showAuthModal();
      }
    });
    document.getElementById('people-empty-square')?.addEventListener('click', () => {
      if (typeof window.switchTab === 'function') window.switchTab('square');
    });
    return;
  }

  const higherTrustBadge = escapeHtml(t('higherTrustBadgeLabel', 'Higher Trust'));
  const phoneBadge = escapeHtml(t('phoneBadgeLabel', 'Phone'));
  const repLabel = escapeHtml(t('repShortLabel', 'Rep'));
  const followingLabel = escapeHtml(t('followingBtnLabel', 'Following'));
  const followLabel = escapeHtml(t('followBtnLabel', 'Follow'));
  const trustedLabel = escapeHtml(t('trustedBtnLabel', 'Trusted'));
  const trustLabel = escapeHtml(t('trustBtnLabel', 'Trust'));

  grid.innerHTML = people
    .map(
      (p) => `
    <div class="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 hover:border-amber-500/40 transition"
         data-witness-uid="${escapeHtml(p.uid || '')}">
      <div class="flex items-start gap-4">
        <div class="h-12 w-12 shrink-0 rounded-full bg-zinc-800 flex items-center justify-center text-xl overflow-hidden">
          ${
            p.photoURL
              ? `<img src="${escapeHtml(p.photoURL)}" alt="" class="h-full w-full object-cover" loading="lazy">`
              : '<span aria-hidden="true">🛡️</span>'
          }
        </div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="font-semibold text-white truncate">${escapeHtml(p.displayName)}</h3>
            ${
              p.zkVerified
                ? `<span class="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">${higherTrustBadge}</span>`
                : p.isPhoneVerified
                  ? `<span class="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">${phoneBadge}</span>`
                  : ''
            }
          </div>
          <p class="mt-1 text-xs text-zinc-400">${repLabel}: ${Number(p.reputation ?? 0)}</p>
          ${p.bio ? `<p class="mt-2 text-sm text-zinc-300 line-clamp-2">${escapeHtml(p.bio)}</p>` : ''}
          ${
            p.uid && auth.currentUser && p.uid !== auth.currentUser.uid
              ? `<div class="mt-3 flex gap-2">
                   <button type="button"
                     class="circle-follow-btn rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-emerald-500/50 hover:text-emerald-400"
                     data-action="follow" data-uid="${escapeHtml(p.uid)}">
                     ${isInCircle(p.uid) ? followingLabel : followLabel}
                   </button>
                   <button type="button"
                     class="circle-trust-btn rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-amber-500/50 hover:text-amber-400"
                     data-action="trust" data-uid="${escapeHtml(p.uid)}">
                     ${isTrusted(p.uid) ? trustedLabel : trustLabel}
                   </button>
                 </div>`
              : ''
          }
        </div>
      </div>
    </div>`
    )
    .join('');

  grid.querySelectorAll('[data-action="follow"]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const target = btn.getAttribute('data-uid');
      if (!target) return;
      if (!auth.currentUser) {
        if (typeof window.showAuthModal === 'function') window.showAuthModal();
        return;
      }
      btn.disabled = true;
      const already = isInCircle(target);
      const ok = already ? await unfollowUser(target) : await followUser(target);
      if (ok) {
        btn.textContent = isInCircle(target)
          ? t('followingBtnLabel', 'Following')
          : t('followBtnLabel', 'Follow');
      }
      btn.disabled = false;
    });
  });

  grid.querySelectorAll('[data-action="trust"]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const target = btn.getAttribute('data-uid');
      if (!target) return;
      if (!auth.currentUser) {
        if (typeof window.showAuthModal === 'function') window.showAuthModal();
        return;
      }
      btn.disabled = true;
      const already = isTrusted(target);
      const ok = already ? await untrustUser(target) : await trustUser(target);
      if (ok) {
        btn.textContent = isTrusted(target)
          ? t('trustedBtnLabel', 'Trusted')
          : t('trustBtnLabel', 'Trust');
      }
      btn.disabled = false;
    });
  });
}

/**
 * Load verified people into the Witness tab grid
 * @param {'all'|'zk'|'phone'} filter
 */
export async function loadVerifiedWitnesses(filter = 'all') {
  _lastWitnessFilter = filter;
  const grid = document.getElementById('verified-witnesses-grid');
  if (!grid) {
    console.warn('[Witness] #verified-witnesses-grid not found');
    return;
  }

  grid.innerHTML = `
    <div class="col-span-full py-16 text-center text-zinc-500">
      <div class="animate-pulse text-4xl mb-3" aria-hidden="true">🛡️</div>
      <p>${escapeHtml(t('loadingVerifiedVoicesText', 'Loading verified voices…'))}</p>
    </div>`;

  try {
    await loadCircle();
  } catch (_) {}

  try {
    let people = [];
    const anonName = t('anonymousWitnessLabel', 'Anonymous Witness');

    if (filter === 'all' || filter === 'zk') {
      const zkQ = query(
        collection(db, 'publicProfiles'),
        where('zkVerified', '==', true),
        limit(30)
      );
      const zkSnap = await getDocs(zkQ);
      zkSnap.forEach((docSnap) => {
        const d = docSnap.data();
        people.push({
          uid: d.uid || docSnap.id,
          displayName: d.displayName || d.name || anonName,
          photoURL: d.photoURL || null,
          reputation: d.reputation || 0,
          zkVerified: true,
          isPhoneVerified: !!(d.isPhoneVerified || d.hasVerifiedPhone || d.isVerified),
          bio: d.bio || ''
        });
      });
    }

    if (filter === 'phone' || (filter === 'all' && people.length === 0)) {
      const phoneQ = query(
        collection(db, 'publicProfiles'),
        where('isPhoneVerified', '==', true),
        limit(30)
      );
      const phoneSnap = await getDocs(phoneQ);
      phoneSnap.forEach((docSnap) => {
        const d = docSnap.data();
        const id = d.uid || docSnap.id;
        if (people.some((p) => p.uid === id)) return;
        people.push({
          uid: id,
          displayName: d.displayName || d.name || anonName,
          photoURL: d.photoURL || null,
          reputation: d.reputation || 0,
          zkVerified: !!d.zkVerified,
          isPhoneVerified: true,
          bio: d.bio || ''
        });
      });
    }

    people.sort((a, b) => (b.reputation || 0) - (a.reputation || 0));
    renderWitnessGrid(people);
  } catch (err) {
    console.error('[Witness] Failed to load people:', err);
    grid.innerHTML = `
      <div class="col-span-full py-16 text-center text-zinc-500">
        <p class="text-4xl mb-3" aria-hidden="true">🛡️</p>
        <p>${escapeHtml(t('couldNotLoadVerifiedVoicesText', 'Could not load verified voices right now.'))}</p>
        <p class="text-xs mt-2 text-zinc-600">${escapeHtml(t('checkIndexesOrRulesHint', 'Check console / Firestore indexes or rules.'))}</p>
      </div>`;
  }
}

if (typeof window !== 'undefined' && !window.__vwCircleLangWired) {
  window.__vwCircleLangWired = true;
  window.addEventListener('languageChanged', () => {
    applyTranslations();
    const list = document.getElementById('circle-list');
    if (list && list.querySelector('#circle-empty-witness')) {
      renderCircleListEmpty();
    }
    if (document.getElementById('verified-witnesses-grid')) {
      loadVerifiedWitnesses(_lastWitnessFilter);
    }
  });
}

window.loadCircle = loadCircle;
window.followUser = followUser;
window.unfollowUser = unfollowUser;
window.trustUser = trustUser;
window.untrustUser = untrustUser;
window.loadVerifiedWitnesses = loadVerifiedWitnesses;
window.renderCircleListEmpty = renderCircleListEmpty;
