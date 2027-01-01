// js/auth.js - Authentication Engine & Identity Handlers
import {
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
  setPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  signInAnonymously,
  getMultiFactorResolver
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";

import {
  auth,
  googleProvider,
  twitterProvider,
  githubProvider,
  db
} from './firebase-config.js';

import { showToast } from './utils.js';
import { updateAppState } from './app-state.js';
import { applyTierTheme, updateTierBadge, clearProfileCache } from './tier.js';
import { initNotifications } from './notifications.js';
import { onAuthStateChangedForZk } from './zk-secret-manager.js';

import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const DEFAULT_TIER = "citizen";
let authActionInProgress = false;
let authInitialized = false;

// ====================== HELPERS ======================

function refreshTierUI() {
  try {
    clearProfileCache?.();
    if (typeof window.refreshTierAndUI === 'function') {
      window.refreshTierAndUI();
    } else {
      applyTierTheme?.();
      updateTierBadge?.();
    }
  } catch (e) {
    console.warn("Tier UI refresh skipped:", e);
  }
}

/**
 * Creates or updates the users/{uid} document.
 * Must satisfy isSafeUserCreation() on first write.
 */
async function createOrUpdateUser(user) {
  if (!user?.uid) return;

  const userRef = doc(db, "users", user.uid);

  try {
    const snap = await getDoc(userRef);

    const safeEmail = (user.email || "").trim();
    const safeDisplayName = (
      user.displayName ||
      (user.isAnonymous ? "Anonymous Citizen" : "Citizen Witness")
    ).trim();
    const safePhotoURL =
      user.photoURL && user.photoURL.trim() ? user.photoURL.trim() : null;

    // Single in-memory copy — avoids a second getDoc for publicProfiles
    let userData = snap.exists() ? (snap.data() || {}) : {};

    if (!snap.exists()) {
      // Minimal + safe fields only — privileged flags (phone, tier elevation) are server-only
      const minimal = {
        uid: user.uid,
        email: safeEmail,
        displayName: safeDisplayName,
        createdAt: serverTimestamp()
      };

      try {
        await setDoc(userRef, {
          ...minimal,
          photoURL: safePhotoURL,
          isAnonymous: !!user.isAnonymous,
          tier: DEFAULT_TIER,
          isVerified: false,
          following: [],
          trusted: [],
          followers: [],
          updatedAt: serverTimestamp()
        });
        console.log("[auth] Full user document created for:", user.uid);
        updateVerificationUI(false);
        if (!user.isAnonymous) {
          showToast("Account created! Welcome to the Public Square.", "success");
        }

        userData = {
          ...minimal,
          photoURL: safePhotoURL,
          isAnonymous: !!user.isAnonymous,
          tier: DEFAULT_TIER,
          isVerified: false,
          following: [],
          trusted: [],
          followers: []
        };
      } catch (createErr) {
        console.warn("[auth] Full create failed, falling back to minimal payload:", createErr);
        try {
          await setDoc(userRef, minimal);
          console.log("[auth] Minimal user document created for:", user.uid);
          updateVerificationUI(false);
          userData = { ...minimal };
        } catch (minErr) {
          // beforeUserCreated Cloud Function may have already written the doc
          console.warn("[auth] Minimal create also failed (likely race with CF):", minErr);
        }
      }
    } else {
      // Existing user
      const existing = userData;
      const changes = {
        lastLoginAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      };

      if (safeDisplayName && safeDisplayName !== existing.displayName) {
        changes.displayName = safeDisplayName;
      }
      if (safePhotoURL !== existing.photoURL) {
        changes.photoURL = safePhotoURL;
      }
      if (safeEmail && safeEmail !== existing.email) {
        changes.email = safeEmail;
      }

      try {
        await updateDoc(userRef, changes);
        console.log("[auth] Updated user document for:", user.uid);
        userData = { ...existing, ...changes };
      } catch (updateErr) {
        console.warn("[auth] Timestamp / profile update failed:", updateErr);
      }

      const isVerified = Boolean(
        existing.isVerified === true ||
          existing.isPhoneVerified === true ||
          existing.hasVerifiedPhone === true
      );
      updateVerificationUI(isVerified);
    }

    // Upsert publicProfiles so Groups / Live Arena can show names
    // (no second getDoc — uses userData from above)
    try {
      const u = userData;

      // Default private if field missing (matches profile.js)
      const isPrivate = u.hidePublicInfo !== false;

      const publicDisplayName = isPrivate
        ? (u.username ? `@${u.username}` : (user.isAnonymous ? 'Anonymous Citizen' : 'Anonymous Witness'))
        : (u.displayName || safeDisplayName || (user.isAnonymous ? 'Anonymous Citizen' : 'Citizen'));

      await setDoc(
        doc(db, 'publicProfiles', user.uid),
        {
          uid: user.uid,
          displayName: publicDisplayName,
          photoURL: isPrivate ? null : (u.photoURL || safePhotoURL || null),
          username: u.username || null,
          bio: isPrivate ? null : (u.bio || null),
          region: isPrivate ? null : (u.region || null),
          tierBadge:
            u.tier === 'citizen_circle' ||
            u.isPhoneVerified ||
            u.hasVerifiedPhone
              ? 'citizen_circle'
              : 'citizen',
          isPrivate: isPrivate,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
      console.log("[auth] publicProfiles upserted successfully for:", user.uid);
    } catch (pubErr) {
      console.warn('[auth] publicProfiles upsert skipped:', pubErr?.message || pubErr);
    }

  } catch (e) {
    console.error("[auth] User document error:", e);
    showToast(
      e?.code === "permission-denied"
        ? "Could not create/update profile (rules blocked it). Check console."
        : "Error updating profile state.",
      "error"
    );
  }
}
    // Upsert publicProfiles so Groups / Live Arena can show names
    try {
      const pubSnap = await getDoc(userRef);
      const u = pubSnap.exists() ? pubSnap.data() : {};

      // Default private if field missing (matches profile.js)
       const isPrivate = u.hidePublicInfo !== false;
      const publicDisplayName = isPrivate
        ? (u.username ? `@${u.username}` : (user.isAnonymous ? 'Anonymous Citizen' : 'Anonymous Witness'))
        : (u.displayName || safeDisplayName || (user.isAnonymous ? 'Anonymous Citizen' : 'Citizen'));

      await setDoc(
        doc(db, 'publicProfiles', user.uid),
        {
          uid: user.uid,
          displayName: publicDisplayName,
          photoURL: isPrivate ? null : (u.photoURL || safePhotoURL || null),
          username: u.username || null,
          bio: isPrivate ? null : (u.bio || null),
          region: isPrivate ? null : (u.region || null),
          tierBadge:
            u.tier === 'citizen_circle' ||
            u.isPhoneVerified ||
            u.hasVerifiedPhone
              ? 'citizen_circle'
              : 'citizen',
          isPrivate: isPrivate,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
      console.log("[auth] publicProfiles upserted successfully for:", user.uid);
    } catch (pubErr) {
      console.warn('[auth] publicProfiles upsert skipped:', pubErr?.message || pubErr);
    }

  } catch (e) {
    console.error("[auth] User document error:", e);
    showToast(
      e?.code === "permission-denied"
        ? "Could not create/update profile (rules blocked it). Check console."
        : "Error updating profile state.",
      "error"
    );
  }
}
export { createOrUpdateUser };
window.createOrUpdateUser = createOrUpdateUser;

export function updateVerificationUI(isVerified = false) {
  const statusEl = document.getElementById('verification-status');
  const verifyBtn = document.getElementById('request-verification-btn');

  if (statusEl) {
    if (isVerified) {
      statusEl.className =
        "inline-flex items-center gap-1.5 text-xs font-bold text-emerald-400 bg-emerald-400/10 px-2.5 py-1 rounded-lg border border-emerald-400/20";
      statusEl.innerHTML =
        `<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Citizen Circle`;
    } else {
      statusEl.className =
        "inline-flex items-center gap-1.5 text-xs font-bold text-amber-400 bg-amber-400/10 px-2.5 py-1 rounded-lg border border-amber-400/20";
      statusEl.innerHTML =
        `<span class="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse"></span> Citizen (Unverified)`;
    }
  }

  if (verifyBtn) {
    verifyBtn.textContent = isVerified ? "Verified" : "Get Verified";
    verifyBtn.disabled = isVerified;
    verifyBtn.classList.toggle("opacity-50", isVerified);
    verifyBtn.classList.toggle("cursor-not-allowed", isVerified);
  }
}

export function savePendingDraft() {
  const mainInput =
    document.getElementById('mainInput') ||
    document.getElementById('squareSearchInput') ||
    document.getElementById('testimonyInput');

  if (mainInput?.value.trim()) {
    try {
      localStorage.setItem('vocal_pending_draft', mainInput.value);
      showToast("Draft saved. We'll restore it after sign-in.", "info");
    } catch (_) {}
  }
}

export function restorePendingDraft() {
  let draft = null;
  try {
    draft = localStorage.getItem('vocal_pending_draft');
  } catch (_) {}
  if (!draft) return;

  let attempts = 0;
  const interval = setInterval(() => {
    const mainInput =
      document.getElementById('mainInput') ||
      document.getElementById('squareSearchInput') ||
      document.getElementById('testimonyInput');

    if (mainInput) {
      mainInput.value = draft;
      showToast("✅ Your testimony draft has been restored!", "success");
      try {
        localStorage.removeItem('vocal_pending_draft');
      } catch (_) {}
      clearInterval(interval);
    } else if (++attempts > 25) {
      clearInterval(interval);
    }
  }, 200);
}

function handleAuthError(error) {
  switch (error?.code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return null;
    case 'auth/popup-blocked':
      return "Popup was blocked by your browser. Switch to redirect mode or enable popups.";
    case 'auth/account-exists-with-different-credential':
      return "An account already exists with this email address using a different login provider.";
    case 'auth/multi-factor-auth-required':
      return null;
    default:
      return error?.message || "Authentication failed. Please try again.";
  }
}

// ====================== ANONYMOUS AUTH ======================

export async function loginAnonymously() {
  if (authActionInProgress) return;
  authActionInProgress = true;

  try {
    savePendingDraft();
    const result = await signInAnonymously(auth);
    if (result?.user) {
      showToast("🛡️ Signed in anonymously", "info");
      closeLoginModal();
      restorePendingDraft();
    }
  } catch (error) {
    console.error("Anonymous login error:", error);
    showToast("Anonymous authentication failed", "error");
  } finally {
    authActionInProgress = false;
  }
}

// ====================== SOCIAL LOGIN ======================

async function socialLogin(provider, providerName, event) {
  if (authActionInProgress) return;
  authActionInProgress = true;

  const btn = event?.target?.closest?.('button');
  let originalBtnContent = null;

  if (btn) {
    originalBtnContent = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('opacity-50', 'cursor-not-allowed');
  }

  const isMobile =
    /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
    window.matchMedia('(display-mode: standalone)').matches;

  try {
    savePendingDraft();

    // Always local persistence (sessionStorage breaks redirect recovery on mobile)
    await setPersistence(auth, browserLocalPersistence);

    // ===== MOBILE: prefer redirect first (avoids "sign in twice" feeling) =====
    if (isMobile) {
      showToast("Opening secure sign-in…", "info");
      if (btn) btn.innerHTML = 'Redirecting…';
      await signInWithRedirect(auth, provider);
      return; // page navigates away
    }

    // ===== DESKTOP: try popup first =====
    try {
      if (btn) btn.innerHTML = 'Signing in…';
      const result = await signInWithPopup(auth, provider);

      if (result?.user) {
        try {
          await result.user.getIdToken(true);
        } catch (_) {}
        try {
          refreshTierUI();
        } catch (_) {}

        showToast(`✅ Signed in with ${providerName}!`, "success");
        closeLoginModal();
        restorePendingDraft();
        // Ensure header buttons update immediately
        updateUIForAuthState(result.user);
      }
      return;
    } catch (popupError) {
      if (popupError.code === "auth/multi-factor-auth-required") {
        const resolver = getMultiFactorResolver(auth, popupError);
        closeLoginModal();
        openMfaChallengeModal(resolver);
        return;
      }

      // Popup blocked / closed → fall back to redirect
      const shouldRedirect =
        ['auth/popup-blocked', 'auth/popup-closed-by-user', 'auth/cancelled-popup-request']
          .includes(popupError.code);

      if (shouldRedirect) {
        showToast("Opening secure sign-in…", "info");
        if (btn) btn.innerHTML = 'Redirecting…';
        await signInWithRedirect(auth, provider);
        return; // page navigates away
      }

      throw popupError;
    }
  } catch (error) {
    if (error.code === "auth/multi-factor-auth-required") {
      const resolver = getMultiFactorResolver(auth, error);
      closeLoginModal();
      openMfaChallengeModal(resolver);
      return;
    }
    if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(error.code)) {
      return;
    }
    console.error(`${providerName} login error:`, error);
    const msg = handleAuthError(error);
    if (msg) showToast(msg, "error");
  } finally {
    authActionInProgress = false;
    if (btn && originalBtnContent) {
      btn.disabled = false;
      btn.classList.remove('opacity-50', 'cursor-not-allowed');
      btn.innerHTML = originalBtnContent;
    }
  }
}

export async function googleLogin(event) {
  return socialLogin(googleProvider, "Google", event);
}

export async function twitterLogin(event) {
  return socialLogin(twitterProvider, "X (Twitter)", event);
}

export async function githubLogin(event) {
  return socialLogin(githubProvider, "GitHub", event);
}

// ====================== LOGOUT & UI ======================

export async function logout() {
  try {
    clearProfileCache?.();
    try {
      if (typeof initNotifications === 'function') {
        initNotifications(null);
      }
    } catch (_) {}

    await signOut(auth);
    onAuthStateChangedForZk(null);
    updateAppState({ isAuthenticated: false, currentUser: null });
    updateVerificationUI(false);
    showToast("Signed out successfully", "success");

    window.dispatchEvent(new CustomEvent('auth-changed', { detail: { user: null } }));
    updateUIForAuthState(null);
  } catch (error) {
    console.error("Logout error:", error);
    showToast("Logout failed", "error");
  }
}

export function requireAuth(message = "Please sign in to proceed.") {
  if (!auth.currentUser) {
    savePendingDraft();
    showToast(message, "info");
    showAuthModal();
    return false;
  }
  return true;
}

export function updateUIForAuthState(userParam = null) {
  const activeUser = userParam || auth.currentUser;
  const isLoggedIn = !!activeUser;

  // ===== Guest / Join buttons – force hide when logged in =====
  const guestSelectors = [
    '#openAuthModalBtn',
    '#openAuthModalBtnMobile',
    '#guest-action-btn',
    '#guest-action-btn-mobile',
    '#guest-action-btn-drawer',
    '.guest-only-btn',
    '#signin-btn',
    '#signin-btn-mobile',
    '#openAuthModalBtn',
    '#openAuthModalBtnMobile'
  ].join(', ');

  document.querySelectorAll(guestSelectors).forEach((el) => {
    if (isLoggedIn) {
      el.classList.add('hidden');
      el.style.display = 'none';          // force hide even if Tailwind flex fights
      el.setAttribute('aria-hidden', 'true');
    } else {
      el.classList.remove('hidden');
      el.style.display = '';             // restore natural display
      el.setAttribute('aria-hidden', 'false');
    }
  });

  // ===== Profile buttons =====
  const profileSelectors = [
    '#userProfileBtn',
    '#userProfileBtnMobile',
    '#profile-btn',
    '#profile-btn-mobile',
    '.profile-action-btn'
  ].join(', ');

  document.querySelectorAll(profileSelectors).forEach((el) => {
    if (isLoggedIn) {
      el.classList.remove('hidden');
      el.style.display = '';
      el.setAttribute('aria-hidden', 'false');
    } else {
      el.classList.add('hidden');
      el.style.display = 'none';
      el.setAttribute('aria-hidden', 'true');
    }
  });

  document.querySelectorAll('.requires-auth')
    .forEach((el) => el.classList.toggle('hidden', !isLoggedIn));

  document.querySelectorAll('#postButton, #btn-photo, #btn-voice')
    .forEach((btn) => {
      if (btn) btn.style.opacity = isLoggedIn ? '1' : '0.6';
    });

  const userAvatarDesktop = document.getElementById('user-avatar-desktop');
  const defaultAvatarDesktop = document.getElementById('default-avatar-icon-desktop');
  const userNameDesktop = document.getElementById('user-name-desktop');

  const userAvatarMobile = document.getElementById('user-avatar-mobile');
  const defaultAvatarMobile = document.getElementById('default-avatar-icon-mobile');
  const userNameMobile = document.getElementById('user-name-mobile');

  if (isLoggedIn && activeUser) {
    if (activeUser.photoURL && userAvatarDesktop) {
      userAvatarDesktop.src = activeUser.photoURL;
      userAvatarDesktop.classList.remove('hidden');
      defaultAvatarDesktop?.classList.add('hidden');
    } else {
      userAvatarDesktop?.classList.add('hidden');
      defaultAvatarDesktop?.classList.remove('hidden');
    }
    if (userNameDesktop && activeUser.displayName) {
      userNameDesktop.textContent = activeUser.displayName.split(' ')[0];
    }

    if (activeUser.photoURL && userAvatarMobile) {
      userAvatarMobile.src = activeUser.photoURL;
      userAvatarMobile.classList.remove('hidden');
      defaultAvatarMobile?.classList.add('hidden');
    } else {
      userAvatarMobile?.classList.add('hidden');
      defaultAvatarMobile?.classList.remove('hidden');
    }
    if (userNameMobile && activeUser.displayName) {
      userNameMobile.textContent = activeUser.displayName.split(' ')[0];
    }
  } else {
    userAvatarDesktop?.classList.add('hidden');
    defaultAvatarDesktop?.classList.remove('hidden');
    if (userNameDesktop) userNameDesktop.textContent = '';

    userAvatarMobile?.classList.add('hidden');
    defaultAvatarMobile?.classList.remove('hidden');
    if (userNameMobile) userNameMobile.textContent = '';
  }

  if (typeof window.updateHeaderButtons === 'function') {
    window.updateHeaderButtons(isLoggedIn);
  }
}

export function showAuthModal() {
  const modal = document.getElementById('authModal');
  if (modal) {
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    modal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }
}

export function closeLoginModal() {
  document.querySelectorAll('#authModal, #loginModal, #createAccountModal')
    .forEach((modal) => {
      if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        modal.setAttribute('aria-hidden', 'true');
      }
    });
  document.body.style.overflow = '';
}

export function openMfaChallengeModal(resolver) {
  window.__pendingMfaResolver = resolver;
  const mfaModal = document.getElementById('mfaChallengeModal');

  if (mfaModal) {
    mfaModal.classList.remove('hidden');
    mfaModal.classList.add('flex');
    mfaModal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  } else {
    console.warn("[auth] MFA modal element (#mfaChallengeModal) not found in DOM.");
    showToast("Multi-factor authentication required, but challenge UI is missing.", "error");
  }
}

export function closeMfaChallengeModal() {
  const mfaModal = document.getElementById('mfaChallengeModal');
  if (mfaModal) {
    mfaModal.classList.add('hidden');
    mfaModal.classList.remove('flex');
    mfaModal.setAttribute('aria-hidden', 'true');
  }
  window.__pendingMfaResolver = null;
  document.body.style.overflow = '';
}

export function openVerificationModal() {
  if (!requireAuth("Please sign in to complete citizen verification.")) return;

  if (typeof window.startPhoneVerification === "function") {
    window.startPhoneVerification();
    return;
  }

  import("./phoneVerification.js")
    .then((m) => {
      if (typeof m.startPhoneVerification === "function") {
        m.startPhoneVerification();
      } else {
        showToast("Phone verification is temporarily unavailable. Refresh and try again.", "error");
      }
    })
    .catch((err) => {
      console.error("[auth] phoneVerification load failed:", err);
      showToast("Could not load phone verification. Refresh the page.", "error");
    });
}

export function closeVerificationModal() {
  const phoneModal = document.getElementById('phoneVerificationModal');
  if (phoneModal) {
    phoneModal.classList.add('hidden');
    phoneModal.classList.remove('flex');
    phoneModal.setAttribute('aria-hidden', 'true');
  }

  const modal = document.getElementById('verificationModal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
}

export function toggleProfileMenu(e) {
  e?.preventDefault();
  e?.stopPropagation();

  const menu = document.getElementById('profile-menu') || document.getElementById('user-dropdown');
  menu?.classList.toggle('hidden');
}

// ====================== EVENT BINDING ======================

export function bindHeaderEvents() {
  if (window.__authDelegationBound) return;
  window.__authDelegationBound = true;

  document.addEventListener('click', (e) => {
    if (e.target.closest('#googleAuthBtn, #googleSignInBtn, [data-action="google-login"], .google-auth-btn')) {
      e.preventDefault();
      googleLogin(e);
      return;
    }

    if (e.target.closest('#twitterAuthBtn, [data-action="twitter-login"], .twitter-auth-btn')) {
      e.preventDefault();
      twitterLogin(e);
      return;
    }

    if (e.target.closest('#githubAuthBtn, [data-action="github-login"], .github-auth-btn')) {
      e.preventDefault();
      githubLogin(e);
      return;
    }

    if (e.target.closest('#anonAuthBtn, [data-action="anon-login"], .anon-auth-btn')) {
      e.preventDefault();
      loginAnonymously();
      return;
    }

    if (e.target.closest('#logoutBtn, #logout-btn, [data-action="logout"], .logout-btn')) {
      e.preventDefault();
      logout();
      return;
    }

    if (e.target.closest('#openAuthModalBtn, #openAuthModalBtnMobile, #guest-action-btn, #guest-action-btn-mobile, #guest-action-btn-drawer, #signin-btn-mobile, .auth-trigger-btn, [data-action="open-auth-modal"]')) {
      e.preventDefault();
      showAuthModal();
      return;
    }

    if (e.target.closest('[data-action="close-auth-modal"], #closeAuthModalBtn')) {
      e.preventDefault();
      closeLoginModal();
      return;
    }

    if (e.target.closest('#userProfileBtn, #userProfileBtnMobile, #profile-btn, #profile-btn-mobile, [data-action="open-profile"]')) {
      e.preventDefault();
      if (typeof window.openProfileModal === 'function') {
        window.openProfileModal();
      } else if (typeof window.openProfile === 'function') {
        window.openProfile();
      }
      return;
    }

    if (e.target.closest('#request-verification-btn')) {
      e.preventDefault();
      openVerificationModal();
      return;
    }

    if (!e.target.closest('#profile-btn, #profile-btn-mobile, #userProfileBtn, #profile-menu, #user-dropdown')) {
      document.querySelectorAll('#profile-menu, #user-dropdown')
        .forEach((el) => el.classList.add('hidden'));
    }
  });
}

export function initAuth() {
  if (authInitialized) {
    return Promise.resolve(auth.currentUser);
  }
  authInitialized = true;

  bindHeaderEvents();

  getRedirectResult(auth)
    .then(async (result) => {
      if (result?.user) {
        try {
          await result.user.getIdToken(true);
        } catch (_) {}
        try {
          refreshTierUI();
        } catch (_) {}
        showToast("Signed in successfully!", "success");
        closeLoginModal();
        restorePendingDraft();
        updateUIForAuthState(result.user);   // ensure header updates after redirect
      }
    })
    .catch((error) => {
      if (error?.code === "auth/multi-factor-auth-required") {
        const resolver = getMultiFactorResolver(auth, error);
        closeLoginModal();
        openMfaChallengeModal(resolver);
        return;
      }
      if (error?.code === "auth/missing-initial-state") {
        console.warn("[auth] Redirect state lost (common on mobile). User can retry.");
        showToast("Sign-in was interrupted. Please try again.", "warning");
        return;
      }
      console.error("Redirect auth error:", error);
      const msg = handleAuthError(error);
      if (msg) showToast(msg, "error");
    });

  return new Promise((resolve) => {
    let first = true;

    onAuthStateChanged(auth, async (user) => {
      try {
        onAuthStateChangedForZk(user);

        if (user) {
          updateAppState({ isAuthenticated: true, currentUser: user });
          await createOrUpdateUser(user);
          try {
            if (typeof initNotifications === "function") {
              initNotifications(user.uid);
            }
          } catch (nErr) {
            console.warn("Notifications init failed:", nErr);
          }
          updateUIForAuthState(user);
          try {
            refreshTierUI();
          } catch (_) {}
        } else {
          updateAppState({ isAuthenticated: false, currentUser: null });
          updateVerificationUI(false);
          try {
            if (typeof initNotifications === "function") {
              initNotifications(null);
            }
          } catch (_) {}
          updateUIForAuthState(null);
        }

        window.dispatchEvent(new CustomEvent("auth-changed", { detail: { user } }));
      } catch (err) {
        console.error("Auth state handler error:", err);
      } finally {
        if (first) {
          first = false;
          resolve(user || null);
        }
      }
    });
  });
}

// Alias for compatibility with callers expecting openAuthModal
export function openAuthModal() {
  return showAuthModal();
}

// Global exports
window.openAuthModal = openAuthModal;
window.showAuthModal = showAuthModal;
window.closeLoginModal = closeLoginModal;
window.logout = logout;
window.googleLogin = googleLogin;
window.twitterLogin = twitterLogin;
window.githubLogin = githubLogin;
window.loginAnonymously = loginAnonymously;
window.openVerificationModal = openVerificationModal;
window.closeVerificationModal = closeVerificationModal;
window.toggleProfileMenu = toggleProfileMenu;
window.initAuth = initAuth;
window.requireAuth = requireAuth;
window.updateUIForAuthState = updateUIForAuthState;
window.openMfaChallengeModal = openMfaChallengeModal;
window.closeMfaChallengeModal = closeMfaChallengeModal;
