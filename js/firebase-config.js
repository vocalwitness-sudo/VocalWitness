// js/firebase-config.js
// World-class Firebase initialization for VocalWitness
// - App Check (reCAPTCHA Enterprise) kept and made non-blocking
// - Optimized for African mobile networks (MTN, Airtel, Glo…)
// - Fail-open design: one service failing does not kill the app
// - Clear logging + production hardening

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  TwitterAuthProvider,
  GithubAuthProvider,
  setPersistence,
  browserLocalPersistence
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";
import { getStorage } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-storage.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app-check.js";

/* ------------------------------------------------------------------ */
/* 1. Config                                                          */
/* ------------------------------------------------------------------ */
const hostDomain = typeof window !== "undefined" && window.location ? window.location.hostname : "";
const isCustomDomain = hostDomain.includes("vocalwitness.com");

const firebaseConfig = {
  apiKey: "AIzaSyATxYekXgjdLP2SfR42FG8rEdajq_pIEb0",
  authDomain: isCustomDomain ? "vocalwitness.com" : "vocalwitness-3affa.firebaseapp.com",
  projectId: "vocalwitness-3affa",
  storageBucket: "vocalwitness-3affa.firebasestorage.app",
  messagingSenderId: "108466981866",
  appId: "1:108466981866:web:b53360ad44012a576c8093"
};

/* ------------------------------------------------------------------ */
/* 2. App singleton                                                   */
/* ------------------------------------------------------------------ */
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

/* ------------------------------------------------------------------ */
/* 3. App Check – non-blocking + fail-open                            */
/* ------------------------------------------------------------------ */
let appCheck = null;

// Defer App Check so it never blocks first paint or login
setTimeout(() => {
  try {
    if (hostDomain === "localhost" || hostDomain.includes("web.app")) {
      // self.FIREBASE_APPCHECK_DEBUG_TOKEN = true; // only for debugging
    }

    appCheck = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider("6LdT0tktAAAAABiw8cRxNV06RyHuvPcvaxXeJ6qM"),
      isTokenAutoRefreshEnabled: true
    });

    console.log("[firebase-config] App Check (reCAPTCHA Enterprise) initialized (deferred)");
  } catch (err) {
    console.warn(
      "[firebase-config] App Check failed – continuing without it (fail-open):",
      err?.message || err
    );
    appCheck = null;
  }
}, 1200); // 1.2s delay – does not block login
/* ------------------------------------------------------------------ */
/* 4. Auth & Persistence (Defensive Fallback for Legacy/Restricted Browsers) */
/* ------------------------------------------------------------------ */
let auth = null;

try {
  auth = getAuth(app);

  setPersistence(auth, browserLocalPersistence).catch((err) => {
    console.warn(
      "[firebase-config] Local persistence restricted or blocked, continuing with default:",
      err?.message || err
    );
  });
} catch (err) {
  console.warn(
    "[firebase-config] Auth initialization warning on legacy browser, applying fallback:",
    err?.message || err
  );
  try {
    auth = getAuth(app);
  } catch (fallbackErr) {
    console.warn(
      "[firebase-config] Auth fallback failed – continuing without auth:",
      fallbackErr?.message || fallbackErr
    );
    auth = null;
  }
}

/* ------------------------------------------------------------------ */
/* 5. Firestore – best settings for mobile + offline                  */
/* ------------------------------------------------------------------ */
let db = null;

try {
  // Prefer the already-initialized instance if it exists
  db = getFirestore(app);
  console.log("[firebase-config] Firestore ready (reused existing instance)");
} catch (_) {
  // First time only
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    }),
    experimentalAutoDetectLongPolling: true
  });
  console.log("[firebase-config] Firestore ready (persistent + auto long-polling)");
}

/* ------------------------------------------------------------------ */
/* 6. Storage + Providers                                             */
/* ------------------------------------------------------------------ */
let storage = null;
try {
  storage = getStorage(app);
} catch (err) {
  console.warn("[firebase-config] Storage initialization warning:", err?.message || err);
  storage = null;
}

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });
googleProvider.addScope("profile");
googleProvider.addScope("email");

const twitterProvider = new TwitterAuthProvider();
const githubProvider = new GithubAuthProvider();
githubProvider.addScope("read:user");

/* ------------------------------------------------------------------ */
/* 7. Exports                                                         */
/* ------------------------------------------------------------------ */
export {
  app,
  appCheck,          // can be null if it failed – callers must tolerate this
  auth,
  db,
  storage,
  googleProvider,
  twitterProvider,
  githubProvider
};
