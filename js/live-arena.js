import {
  Room,
  RoomEvent,
  Track,
  createLocalAudioTrack
} from 'https://cdn.jsdelivr.net/npm/livekit-client@2.5.0/dist/livekit-client.esm.mjs';
import { getFunctions, httpsCallable } from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-functions.js';
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  getDoc,
  getDocs,
  doc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  arrayUnion,
  arrayRemove,
  increment,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js';
import { renderWitnessAuthorBadge } from './badges.js';
import { assertRateLimit, RL } from './rate-limit.js';
import { getPublicProfiles, profileChipHtml } from './profile-cache.js';
import { auth, db, app } from './firebase-config.js';
import { applyTranslations, t } from './i18n.js';

const GOAL = 500;

let roomsUnsubscribe = null;
let participantsUnsubscribe = null;
let currentRoomId = null;
let isSpeaking = false;
let livekitRoom = null;
let localAudioTrack = null;
let currentFilter = 'all';
let allRoomsCache = [];
let isHost = false;
let myParticipantDocId = null;
let liveArenaInitialized = false;
let beforeUnloadWired = false;
let currentRoomData = null;
let activeRoomUnsubscribe = null;
let roomAdminChromeWired = false;

function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function setReactBtnActive(btn, on) {
  if (!btn) return;
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (on) {
    btn.classList.add('ring-2', 'ring-sky-400/60', 'bg-sky-500/20');
  } else {
    btn.classList.remove('ring-2', 'ring-sky-400/60', 'bg-sky-500/20');
  }
}

async function syncMyReactionButtons(roomId) {
  const uid = auth.currentUser?.uid;
  if (!uid || !roomId) return;
  try {
    const snap = await getDoc(doc(db, 'liveRooms', roomId, 'participants', uid));
    const mine = snap.exists() ? (snap.data()?.myReactions || {}) : {};
    document.querySelectorAll('.room-react-btn').forEach((btn) => {
      const type = btn.dataset.reaction;
      setReactBtnActive(btn, !!mine[type]);
    });
  } catch (e) {
    console.warn('[LiveArena] sync myReactions', e);
  }
}

function safeRateLimit(action, opts) {
  try {
    assertRateLimit(action, opts);
    return true;
  } catch (e) {
    if (typeof showToast === 'function') {
      showToast(e?.message || t('pleaseSlowDownToast', 'Please slow down'), 'warning');
    }
    return false;
  }
}

function updateProgressBanner(count) {
  const n = typeof count === 'number' && count >= 0 ? count : 0;
  const countEl = document.getElementById('verifiedCount');
  const progressBar = document.getElementById('verifiedProgress');
  const progressText = document.getElementById('progressText');

  if (countEl) countEl.textContent = n.toLocaleString();

  if (progressBar) {
    const pct = Math.min((n / GOAL) * 100, 100);
    progressBar.style.width = `${pct}%`;
    progressBar.setAttribute('aria-valuenow', String(n));
  }

  if (progressText) {
    progressText.textContent =
      n >= GOAL
        ? t('globalStagesUnlockedText', '🎉 Full global stages unlocked!')
        : n === 0
          ? t('zeroVerifiedFirst500Text', '0 verified · be among the first 500')
          : t('moreCitizensNeededText', '{count} more citizens needed for mega-stages', {
              count: (GOAL - n).toLocaleString()
            });
  }
}

// ---------------------------------------------------------------------------
// Lobby boot
// ---------------------------------------------------------------------------
export function initLiveArena() {
  if (liveArenaInitialized) {
    console.log('[LiveArena] already initialized – skipping duplicate start');
    return;
  }
  liveArenaInitialized = true;

  console.log('[LiveArena] production engine starting…');

  if (typeof listenToVerifiedCount === 'function') {
    listenToVerifiedCount((count) => {
      updateProgressBanner(count);
    });
  }

  if (roomsUnsubscribe) roomsUnsubscribe();
  const roomsQuery = query(
    collection(db, 'liveRooms'),
    where('isLive', '==', true),
    orderBy('participantCount', 'desc'),
    limit(80)
  );
  roomsUnsubscribe = onSnapshot(
    roomsQuery,
    (snap) => {
      allRoomsCache = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      applyFilterAndRender();
    },
    (err) => {
      console.warn('[LiveArena] Index building or query error, falling back without orderBy:', err);

      roomsUnsubscribe = onSnapshot(
        query(collection(db, 'liveRooms'), where('isLive', '==', true), limit(80)),
        (snap) => {
          allRoomsCache = snap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (b.participantCount || 0) - (a.participantCount || 0));
          applyFilterAndRender();
        },
        (err2) => {
          console.error('[LiveArena] rooms listener fallback error:', err2);
          const grid = document.getElementById('liveRoomsGrid');
          if (grid) {
            const needIndex = /index/i.test(err2?.message || err?.message || '');
            grid.innerHTML = `
              <div class="col-span-full py-16 text-center text-red-400">
                <p class="font-medium">${escapeHTML(t('couldNotLoadLiveRoomsTitle', 'Could not load live rooms'))}</p>
                <p class="text-sm text-zinc-500 mt-1">
                  ${escapeHTML(
                    needIndex
                      ? t(
                          'missingCompositeIndexHint',
                          'Firestore index missing for isLive + participantCount. Deploy indexes or use the link in the browser console.'
                        )
                      : err2?.message || t('checkConnectionPermissionsHint', 'Check connection or permissions, then refresh.')
                  )}
                </p>
              </div>`;
          }
        }
      );
    }
  );

  const createBtn = document.getElementById('createRoomBtn');
  const createModal = document.getElementById('createRoomModal');
  const closeCreateModalBtn = document.getElementById('closeCreateRoomModalBtn');
  const cancelCreateRoomBtn = document.getElementById('cancelCreateRoomBtn');
  const submitCreateRoomBtn = document.getElementById('submitCreateRoomBtn');

  const closeCreateModal = () => {
    createModal?.classList.add('hidden');
    createModal?.classList.remove('flex');
  };

  if (createBtn && !createBtn.dataset.wired) {
    createBtn.dataset.wired = '1';
    createBtn.addEventListener('click', async () => {
      if (typeof requireAuth === 'function' && !requireAuth(t('signInToStartRoomPrompt', 'Sign in to start a room'))) return;
      await populateArenaGroupDropdown();
      createModal?.classList.remove('hidden');
      createModal?.classList.add('flex');
    });
  }

  if (closeCreateModalBtn && !closeCreateModalBtn.dataset.wired) {
    closeCreateModalBtn.dataset.wired = '1';
    closeCreateModalBtn.addEventListener('click', closeCreateModal);
  }
  if (cancelCreateRoomBtn && !cancelCreateRoomBtn.dataset.wired) {
    cancelCreateRoomBtn.dataset.wired = '1';
    cancelCreateRoomBtn.addEventListener('click', closeCreateModal);
  }

  if (submitCreateRoomBtn && !submitCreateRoomBtn.dataset.wired) {
    submitCreateRoomBtn.dataset.wired = '1';
    submitCreateRoomBtn.addEventListener('click', async () => {
      const titleInput = document.getElementById('roomTitleInput');
      const categoryInput = document.getElementById('roomCategoryInput');
      const groupSelect = document.getElementById('arenaGroupSelect');
      const privacyInput = document.getElementById('roomPrivacyInput');

      const title = titleInput?.value || '';
      if (title.trim().length < 6) {
        if (typeof showToast === 'function') {
          showToast(t('titleTooShortMin6Toast', 'Title too short (min 6 characters)'), 'warning');
        }
        return;
      }

      try {
        const roomId = await createRoomWithOptions(
          title,
          categoryInput?.value || 'General',
          groupSelect?.value || null,
          privacyInput?.value || 'open'
        );
        if (roomId) {
          closeCreateModal();
          if (titleInput) titleInput.value = '';
          window.joinLiveRoom(roomId);
        }
      } catch (err) {
        if (err?.code === 'rate-limited') return;
        console.error(err);
        if (typeof showToast === 'function') {
          showToast(t('failedToCreateRoomToast', 'Failed to create room'), 'error');
        }
      }
    });
  }

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => {
      currentFilter = btn.dataset.filter || 'all';
      document.querySelectorAll('[data-filter]').forEach((b) => {
        b.classList.remove('bg-sky-500/20', 'text-sky-300', 'border-sky-500/40', 'border');
        b.classList.add('bg-zinc-800', 'text-zinc-400');
      });
      btn.classList.remove('bg-zinc-800', 'text-zinc-400');
      btn.classList.add('bg-sky-500/20', 'text-sky-300', 'border', 'border-sky-500/40');
      applyFilterAndRender();
    });
  });

  if (!window.__vwArenaLangWired) {
    window.__vwArenaLangWired = true;
    window.addEventListener('languageChanged', () => {
      applyTranslations();
      const countEl = document.getElementById('verifiedCount');
      if (countEl) {
        const parsed = Number(String(countEl.textContent || '0').replace(/,/g, ''));
        updateProgressBanner(Number.isFinite(parsed) ? parsed : 0);
      }
      applyFilterAndRender();
      if (currentRoomData && activeRoomUnsubscribe) {
        renderRoomAdminPanel(currentRoomData);
      }
    });
  }

  const urlParams = new URLSearchParams(window.location.search);
  const roomId = urlParams.get('room');
  if (roomId) {
    window.joinLiveRoom(roomId, true);
  }

  if (!beforeUnloadWired) {
    beforeUnloadWired = true;
    window.addEventListener('beforeunload', () => {
      if (currentRoomId) window.leaveCurrentRoom(true);
    });
  }
}

function applyFilterAndRender() {
  let rooms = [...allRoomsCache];

  if (currentFilter === 'near') {
    rooms = rooms.filter((r) => r.city);
  } else if (currentFilter === 'circle') {
    rooms = rooms.filter((r) => r.tierRequired && r.tierRequired !== 'Open');
  } else if (currentFilter !== 'all') {
    const f = currentFilter.toLowerCase();
    rooms = rooms.filter(
      (r) =>
        (r.category || '').toLowerCase() === f ||
        (r.title || '').toLowerCase().includes(f) ||
        (r.description || '').toLowerCase().includes(f)
    );
  }

  renderRooms(rooms);
}

function renderRooms(rooms) {
  const grid = document.getElementById('liveRoomsGrid');
  if (!grid) return;

  if (!rooms.length) {
    grid.innerHTML = `
      <div class="col-span-full py-20 text-center text-zinc-500">
        <div class="text-6xl mb-5 opacity-70" aria-hidden="true">🌍</div>
        <p class="text-xl font-medium text-zinc-300">${escapeHTML(t('noLiveRoomsYetTitle', 'No live rooms yet'))}</p>
        <p class="text-sm mt-2 text-zinc-500">${escapeHTML(t('noLiveRoomsYetSubtitle', 'Be the first to open a stage for the world'))}</p>
        <button type="button" id="arena-empty-create"
          class="mt-6 inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-sky-500 to-cyan-500 px-5 py-2.5 text-sm font-bold text-white shadow-lg shadow-sky-500/25 hover:brightness-110 active:scale-95">
          ${escapeHTML(t('startARoomBtn', '+ Start a Room'))}
        </button>
      </div>`;
    document.getElementById('arena-empty-create')?.addEventListener('click', () => {
      document.getElementById('createRoomBtn')?.click();
    });
    return;
  }

  const liveBadge = escapeHTML(t('liveBadgeLabel', 'LIVE'));
  const speakingSuffix = escapeHTML(t('speakingCountSuffix', 'speaking'));
  const listeningSuffix = escapeHTML(t('listeningCountSuffix', 'listening'));
  const defaultCategory = escapeHTML(t('generalCategoryLabel', 'General'));
  const globalLabel = escapeHTML(t('globalScopeLabel', 'Global'));
  const openTierLabel = escapeHTML(t('openTierLabel', 'Open'));

  grid.innerHTML = rooms
    .map((room) => {
      const category = room.category || defaultCategory;
      const speaking = room.speakingCount || 0;
      const reactions = room.reactions || {};
      const likes = reactions.like || 0;
      const claps = reactions.clap || 0;

      return `
    <div class="glass rounded-2xl border border-sky-500/20 p-5 hover:border-sky-400/50 hover:scale-[1.01] transition-all cursor-pointer group relative overflow-hidden"
         onclick="window.joinLiveRoom('${escapeHTML(room.id)}')"
         role="button"
         tabindex="0">
      <div class="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-sky-500/0 via-sky-500/60 to-sky-500/0 opacity-0 group-hover:opacity-100 transition"></div>

      <div class="flex justify-between mb-3">
        <div class="flex items-center gap-2">
          <span class="relative flex h-2.5 w-2.5">
            <span class="animate-ping absolute h-full w-full rounded-full bg-red-400 opacity-75"></span>
            <span class="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500"></span>
          </span>
          <span class="text-[11px] font-bold text-red-400 tracking-wide">${liveBadge}</span>
          ${speaking > 0 ? `<span class="text-[11px] text-sky-400">${Number(speaking)} ${speakingSuffix}</span>` : ''}
        </div>
        <span class="text-xs text-zinc-400 font-medium">${Number(room.participantCount || 0)} ${listeningSuffix}</span>
      </div>

      <h4 class="font-bold text-white text-lg group-hover:text-sky-300 line-clamp-2 leading-snug">${escapeHTML(room.title)}</h4>

      ${room.description ? `<p class="text-sm text-zinc-400 mt-1.5 line-clamp-2">${escapeHTML(room.description)}</p>` : ''}

      <div class="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
        ${claps ? `<span><span aria-hidden="true">👏</span> ${Number(claps)}</span>` : ''}
        ${likes ? `<span><span aria-hidden="true">👍</span> ${Number(likes)}</span>` : ''}
      </div>

      <div class="mt-4 flex items-center justify-between text-xs">
        <div class="flex items-center gap-2">
          <span class="text-zinc-500">${room.city ? `<span aria-hidden="true">📍</span> ${escapeHTML(room.city)}` : `<span aria-hidden="true">🌐</span> ${globalLabel}`}</span>
          <span class="px-2 py-0.5 rounded-md bg-zinc-800 text-zinc-400">${escapeHTML(category)}</span>
        </div>
        <span class="px-2 py-0.5 rounded-md bg-sky-500/10 text-sky-400 font-medium">${escapeHTML(room.tierRequired || openTierLabel)}</span>
      </div>
    </div>`;
    })
    .join('');
}

export async function populateArenaGroupDropdown() {
  const select = document.getElementById('arenaGroupSelect');
  if (!select || !auth.currentUser) return;

  try {
    const q = query(
      collection(db, 'groups'),
      where('members', 'array-contains', auth.currentUser.uid)
    );
    const snap = await getDocs(q);

    select.innerHTML = `<option value="">${escapeHTML(t('noneGlobalPublicArenaOption', '🌐 None (Global Public Arena)'))}</option>`;
    snap.forEach((docSnap) => {
      const group = docSnap.data();
      const option = document.createElement('option');
      option.value = docSnap.id;
      option.textContent = `👥 ${group.name} (${group.visibility || t('publicBadgeLabel', 'Public')})`;
      select.appendChild(option);
    });
  } catch (err) {
    console.error('Failed to populate groups in Live Arena:', err);
  }
}

async function createRoomWithOptions(title, category, groupId, privacy) {
  if (!safeRateLimit('live_join', RL.live_join)) {
    const e = new Error('rate limited');
    e.code = 'rate-limited';
    throw e;
  }

  const userTier = typeof getCurrentUserTier === 'function' ? await getCurrentUserTier() : 'citizen';
  const uid = auth.currentUser.uid;
  const citizenLabel = t('citizenRoleLabel', 'Citizen');
  const openTierConst = typeof TIERS !== 'undefined' && TIERS.CITIZEN ? TIERS.CITIZEN : 'citizen';

  const roomPayload = {
    title: title.trim().slice(0, 120),
    category: (category || 'General').trim().slice(0, 40),
    groupId: groupId || null,
    isGroupOnly: !!groupId,
    privacy: privacy || 'open',
    createdBy: uid,
    hostUid: uid,
    coHosts: [uid],
    speakers: [uid],
    participants: [uid],
    pendingRequests: [],
    suspendedSpeakers: [],
    bannedUsers: [],
    createdAt: serverTimestamp(),
    isLive: true,
    participantCount: 1,
    speakingCount: 0,
    reactions: { clap: 0, fire: 0, like: 0, dislike: 0 },
    tierRequired: userTier === openTierConst ? 'Open' : userTier,
    lastActivityAt: serverTimestamp()
  };

  const roomRef = await addDoc(collection(db, 'liveRooms'), roomPayload);

  await setDoc(doc(db, 'liveRooms', roomRef.id, 'participants', uid), {
    uid,
    displayName: auth.currentUser.displayName || citizenLabel,
    photoURL: auth.currentUser.photoURL || null,
    tier: userTier,
    joinedAt: serverTimestamp(),
    isSpeaking: false,
    isMuted: false,
    isHost: true,
    handRaised: false,
    myReactions: { clap: false, fire: false, like: false, dislike: false }
  });

  if (typeof showToast === 'function') {
    showToast(t('roomCreatedYouAreHostToast', 'Room created – you are the host'), 'success');
  }
  return roomRef.id;
}

window.joinLiveRoom = async function (roomId, alreadyInUrl = false) {
  if (typeof requireAuth === 'function' && !requireAuth(t('signInToJoinPrompt', 'Sign in to join'))) return;
  if (!roomId || currentRoomId === roomId) return;

  if (!safeRateLimit('live_join', RL.live_join)) return;

  try {
    const roomSnap = await getDoc(doc(db, 'liveRooms', roomId));
    if (!roomSnap.exists()) {
      if (typeof showToast === 'function') {
        showToast(t('roomNoLongerExistsToast', 'This room no longer exists'), 'error');
      }
      return;
    }

    const roomData = roomSnap.data() || {};
    const uid = auth.currentUser.uid;

    if (roomData.bannedUsers?.includes(uid)) {
      if (typeof showToast === 'function') {
        showToast(t('expelledBannedFromRoomToast', '🚫 You have been expelled and banned from this room.'), 'error');
      }
      return;
    }

    if (roomData.isLive === false) {
      if (typeof showToast === 'function') {
        showToast(t('stageHasEndedToast', 'This stage has ended'), 'error');
      }
      return;
    }

    if (currentRoomId) await window.leaveCurrentRoom(true);

    currentRoomId = roomId;
    isHost = roomData.createdBy === uid || roomData.hostUid === uid;
    myParticipantDocId = uid;

    const userTier = typeof getCurrentUserTier === 'function' ? await getCurrentUserTier() : 'citizen';
    const partRef = doc(db, 'liveRooms', roomId, 'participants', uid);
    const existingPart = await getDoc(partRef);

    try {
      await updateDoc(doc(db, 'liveRooms', roomId), {
        lastActivityAt: serverTimestamp()
      });
    } catch (e) {
      console.warn('[LiveArena] room activity touch skipped:', e?.message || e);
    }

    await setDoc(
      partRef,
      {
        uid,
        displayName: auth.currentUser.displayName || t('citizenRoleLabel', 'Citizen'),
        photoURL: auth.currentUser.photoURL || null,
        tier: userTier,
        joinedAt: existingPart.exists()
          ? existingPart.data()?.joinedAt || serverTimestamp()
          : serverTimestamp(),
        isSpeaking: false,
        isMuted: false,
        isHost,
        handRaised: false,
        myReactions: existingPart.exists()
          ? (existingPart.data()?.myReactions || {
              clap: false,
              fire: false,
              like: false,
              dislike: false
            })
          : { clap: false, fire: false, like: false, dislike: false }
      },
      { merge: true }
    );

    if (!alreadyInUrl) {
      history.pushState({}, '', `?room=${encodeURIComponent(roomId)}`);
    }

    showActiveRoom(roomId, { id: roomId, ...roomData });
    listenAndRenderRoomModeration(roomId);
  } catch (err) {
    console.error(err);
    currentRoomId = null;
    if (typeof showToast === 'function') {
      showToast(t('couldNotJoinRoomToast', 'Could not join room'), 'error');
    }
  }
};

async function showActiveRoom(roomId, room = {}) {
  document.getElementById('lobbyView')?.classList.add('hidden');

  let stage = document.getElementById('activeRoomView');
  if (!stage) {
    stage = document.createElement('div');
    stage.id = 'activeRoomView';
    document.body.appendChild(stage);
  }

  const reactions = room.reactions || {};

  stage.innerHTML = `
    <div class="fixed inset-0 z-50 bg-[#0a0f1c] flex flex-col">
      <div class="flex items-center justify-between px-3 sm:px-4 py-3 border-b border-zinc-800/80 bg-zinc-900/70 backdrop-blur-xl gap-2">
        <div class="flex items-center gap-2 sm:gap-3 min-w-0">
          <button type="button" onclick="window.leaveCurrentRoom()"
                  class="p-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 transition shrink-0"
                  aria-label="${escapeHTML(t('leaveRoomAriaLabel', 'Leave room'))}">←</button>
          <div class="min-w-0">
            <h2 class="font-bold text-white truncate text-base sm:text-lg">${escapeHTML(room.title || t('liveRoomDefaultTitle', 'Live Room'))}</h2>
            <p class="text-xs text-red-400 flex items-center gap-1.5 mt-0.5 flex-wrap">
              <span class="relative flex h-2 w-2 shrink-0">
                <span class="animate-ping absolute h-full w-full rounded-full bg-red-400 opacity-75"></span>
                <span class="relative inline-flex h-2 w-2 rounded-full bg-red-500"></span>
              </span>
              ${escapeHTML(t('liveBadgeLabel', 'LIVE'))} • <span id="liveListenerCount">${Number(room.participantCount || 1)}</span> ${escapeHTML(t('listeningCountSuffix', 'listening'))}
              ${room.category ? `• ${escapeHTML(room.category)}` : ''}
            </p>
          </div>
        </div>
        <div class="flex items-center gap-1.5 sm:gap-2 shrink-0 flex-wrap justify-end">
          <button id="openRoomAdminBtn" type="button"
                  class="px-2.5 sm:px-3 py-1.5 rounded-lg bg-sky-500/20 text-sky-300 text-xs sm:text-sm font-medium hover:bg-sky-500/30 transition flex items-center gap-1">
            <span aria-hidden="true">🛡️</span> <span class="hidden sm:inline">${escapeHTML(t('moderationBtnLabel', 'Moderation'))}</span>
          </button>
          <button id="corroborateBtn" type="button"
                  class="px-2.5 sm:px-3 py-1.5 rounded-lg bg-emerald-500/15 text-emerald-400 text-xs sm:text-sm font-medium hover:bg-emerald-500/25 transition flex items-center gap-1.5">
            <span aria-hidden="true">✅</span> <span class="hidden sm:inline">${escapeHTML(t('iSawThisBtnLabel', 'I saw this'))}</span>
            <span id="corroborationCount" class="bg-emerald-500/20 text-emerald-300 text-xs px-1.5 py-0.5 rounded-md font-bold">0</span>
          </button>
          <button id="sealBtn" type="button"
                  class="px-2.5 sm:px-3 py-1.5 rounded-lg bg-amber-500/15 text-amber-400 text-xs sm:text-sm font-medium hover:bg-amber-500/25 transition">
            <span aria-hidden="true">🛡️</span> ${escapeHTML(t('sealBtnLabel', 'Seal'))}
          </button>
          <button id="dropEvidenceBtn" type="button"
                  class="px-2.5 sm:px-3 py-1.5 rounded-lg bg-sky-500/15 text-sky-400 text-xs sm:text-sm font-medium hover:bg-sky-500/25 transition">
            <span aria-hidden="true">📎</span> <span class="hidden sm:inline">${escapeHTML(t('dropEvidenceBtnLabel', 'Drop Evidence'))}</span>
          </button>
          <button id="shareRoomBtnTop" type="button"
                  class="px-2.5 sm:px-3 py-1.5 rounded-lg bg-zinc-800 text-zinc-300 text-xs sm:text-sm hover:bg-zinc-700 transition">
            <span aria-hidden="true">🔗</span> ${escapeHTML(t('shareBtnLabel', 'Share'))}
          </button>
        </div>
      </div>

      <div class="flex-1 flex flex-col lg:flex-row overflow-hidden">
        <div class="flex-1 p-4 lg:p-6 flex flex-col min-h-0">
          <div class="flex-1 flex items-center justify-center min-h-0 overflow-y-auto">
            <div id="speakersArea" class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-5 w-full max-w-4xl">
              <div class="col-span-full text-center text-zinc-500 py-16">
                <div class="text-5xl mb-3 opacity-60" aria-hidden="true">🎤</div>
                <p class="font-medium">${escapeHTML(t('noOneSpeakingYetTitle', 'No one is speaking yet'))}</p>
                <p class="text-sm mt-1 text-zinc-600">${escapeHTML(t('holdMicToTakeStageHint', 'Hold the mic to take the stage'))}</p>
              </div>
            </div>
          </div>

          <div class="mt-4 flex flex-col items-center gap-3 pb-2 shrink-0">
            <button id="pushToTalkBtn" type="button"
                    class="w-24 h-24 rounded-full bg-gradient-to-br from-sky-500 to-cyan-500 text-white text-3xl shadow-2xl shadow-sky-500/30 active:scale-95 transition-all flex items-center justify-center select-none"
                    aria-label="${escapeHTML(t('holdToSpeakAriaLabel', 'Hold to speak'))}">🎤</button>
            <p class="text-sm text-zinc-400" id="talkStatus">${escapeHTML(t('holdToSpeakReleaseToStopHint', 'Hold to speak • Release to stop'))}</p>

            <div class="flex flex-wrap justify-center gap-2 mt-1">
              <button id="raiseHandBtn" type="button"
                     class="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200 transition"><span aria-hidden="true">✋</span> ${escapeHTML(t('raiseHandBtnLabel', 'Raise Hand'))}</button>
              <button type="button" data-reaction="clap" class="room-react-btn px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm transition" title="${escapeHTML(t('reactionClapTitle', 'Clap'))}">👏</button>
              <button type="button" data-reaction="fire" class="room-react-btn px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm transition" title="${escapeHTML(t('reactionFireTitle', 'Fire'))}">🔥</button>
              <button type="button" data-reaction="like" class="room-react-btn px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm transition" title="${escapeHTML(t('reactionAgreeTitle', 'Agree'))}">👍</button>
              <button type="button" data-reaction="dislike" class="room-react-btn px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm transition" title="${escapeHTML(t('reactionDisagreeTitle', 'Disagree'))}">👎</button>
              <button type="button" id="shareRoomBtn"
                      class="px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm transition" title="${escapeHTML(t('shareRoomTitle', 'Share room'))}"><span aria-hidden="true">🔗</span> ${escapeHTML(t('shareBtnLabel', 'Share'))}</button>
            </div>

            <div id="liveReactionCounts" class="flex flex-wrap justify-center gap-3 text-xs text-zinc-400 mt-0.5">
              <span><span aria-hidden="true">👏</span> <b id="count-clap">${Number(reactions.clap || 0)}</b></span>
              <span><span aria-hidden="true">🔥</span> <b id="count-fire">${Number(reactions.fire || 0)}</b></span>
              <span><span aria-hidden="true">👍</span> <b id="count-like">${Number(reactions.like || 0)}</b></span>
              <span><span aria-hidden="true">👎</span> <b id="count-dislike">${Number(reactions.dislike || 0)}</b></span>
            </div>

            <div id="hostControls" class="hidden mt-2 flex flex-wrap justify-center gap-2">
              <button id="muteAllBtn" type="button" class="px-3 py-1.5 rounded-lg bg-zinc-800 text-sm hover:bg-zinc-700"><span aria-hidden="true">🔇</span> ${escapeHTML(t('muteAllBtnLabel', 'Mute All'))}</button>
              <button id="unmuteAllBtn" type="button" class="px-3 py-1.5 rounded-lg bg-zinc-800 text-sm hover:bg-zinc-700"><span aria-hidden="true">🔊</span> ${escapeHTML(t('unmuteAllBtnLabel', 'Unmute All'))}</button>
              <button id="lowerHandsBtn" type="button" class="px-3 py-1.5 rounded-lg bg-zinc-800 text-sm hover:bg-zinc-700"><span aria-hidden="true">✋</span> ${escapeHTML(t('lowerAllHandsBtnLabel', 'Lower All Hands'))}</button>
              <button id="closeStageBtn" type="button" class="px-3 py-1.5 rounded-lg bg-red-600/30 text-red-400 text-sm hover:bg-red-600/50"><span aria-hidden="true">🔒</span> ${escapeHTML(t('endStageAndSealBtnLabel', 'End Stage & Seal'))}</button>
            </div>
          </div>
        </div>

        <div class="w-full lg:w-80 border-t lg:border-t-0 lg:border-l border-zinc-800 bg-zinc-900/40 flex flex-col max-h-[40vh] lg:max-h-none">
          <div class="p-4 border-b border-zinc-800 font-medium text-sm text-zinc-300 flex justify-between">
            <span>${escapeHTML(t('inThisRoomHeading', 'In this room'))}</span>
            <span id="sidebarCount" class="text-zinc-500">0</span>
          </div>
          <div id="participantsList" class="flex-1 overflow-y-auto p-3 space-y-1.5"></div>
        </div>
      </div>
    </div>

    <div id="dropEvidenceModal" class="hidden fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/70 p-4">
      <div class="w-full max-w-md rounded-2xl bg-zinc-900 border border-zinc-700 p-5 shadow-2xl">
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-bold text-white"><span aria-hidden="true">📎</span> ${escapeHTML(t('dropEvidenceModalTitle', 'Drop Evidence into this Room'))}</h3>
          <button id="closeDropEvidenceBtn" type="button" class="text-zinc-400 hover:text-white text-xl" aria-label="${escapeHTML(t('closeBtnAriaLabel', 'Close'))}">✕</button>
        </div>
        <textarea id="dropEvidenceNote" rows="3" maxlength="500"
          placeholder="${escapeHTML(t('dropEvidenceNotePlaceholder', 'Describe what you are seeing or hearing right now (optional)'))}"
          class="w-full rounded-xl border border-zinc-700 bg-zinc-800 p-3 text-sm text-white placeholder-zinc-500 focus:border-sky-500 focus:outline-none mb-3"></textarea>
        <div class="flex gap-2 mb-4">
          <label class="flex-1 cursor-pointer rounded-xl border border-zinc-700 bg-zinc-800 py-3 text-center text-sm text-zinc-300 hover:border-sky-500 hover:text-sky-300 transition">
            <span aria-hidden="true">📷</span> ${escapeHTML(t('photoLabel', 'Photo'))}
            <input type="file" id="dropEvidencePhoto" accept="image/*" class="hidden">
          </label>
          <label class="flex-1 cursor-pointer rounded-xl border border-zinc-700 bg-zinc-800 py-3 text-center text-sm text-zinc-300 hover:border-sky-500 hover:text-sky-300 transition">
            <span aria-hidden="true">🎤</span> ${escapeHTML(t('audioLabel', 'Audio'))}
            <input type="file" id="dropEvidenceAudio" accept="audio/*" class="hidden">
          </label>
        </div>
        <p id="dropEvidenceFileName" class="text-xs text-zinc-500 mb-3 min-h-[1rem]"></p>
        <button id="confirmDropEvidenceBtn" type="button"
          class="w-full rounded-xl bg-sky-500 py-3 text-sm font-bold text-white hover:bg-sky-400 active:scale-[0.98] transition">
          <span aria-hidden="true">🛡️</span> ${escapeHTML(t('sealEvidenceForRoomBtn', 'Seal Evidence for this Room'))}
        </button>
      </div>
    </div>
  `;

  stage.classList.remove('hidden');

  if (isHost) {
    document.getElementById('hostControls')?.classList.remove('hidden');
  }

  wireActiveRoomControls(roomId);
  wireDropEvidenceModal(roomId);

  if (participantsUnsubscribe) participantsUnsubscribe();
  participantsUnsubscribe = onSnapshot(
    collection(db, 'liveRooms', roomId, 'participants'),
    (snap) => {
      const participants = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderParticipants(participants);
      const count = participants.length;
      const liveCount = document.getElementById('liveListenerCount');
      const sideCount = document.getElementById('sidebarCount');
      if (liveCount) liveCount.textContent = count;
      if (sideCount) sideCount.textContent = count;
    },
    (err) => console.error('[LiveArena] participants error:', err)
  );

  if (window._corrUnsub) {
    try {
      window._corrUnsub();
    } catch (_) {}
  }
  window._corrUnsub = onSnapshot(collection(db, 'liveRooms', roomId, 'corroborations'), (snap) => {
    const el = document.getElementById('corroborationCount');
    if (el) {
      el.textContent = snap.size;
      if (snap.size > 0) {
        el.classList.add('animate-pulse');
        setTimeout(() => el.classList.remove('animate-pulse'), 800);
      }
    }
  });

  if (window._reactUnsub) {
    try {
      window._reactUnsub();
    } catch (_) {}
  }
  window._reactUnsub = onSnapshot(doc(db, 'liveRooms', roomId), (snap) => {
    const r = snap.data()?.reactions || {};
    ['clap', 'fire', 'like', 'dislike'].forEach((k) => {
      const el = document.getElementById(`count-${k}`);
      if (el) el.textContent = Math.max(0, Number(r[k]) || 0);
    });
  });

  function renderParticipants(participants) {
    const list = document.getElementById('participantsList');
    const speakersArea = document.getElementById('speakersArea');
    if (!list || !speakersArea) return;

    const citizenLabel = escapeHTML(t('citizenRoleLabel', 'Citizen'));
    const hostBadge = escapeHTML(t('hostBadgeLabel', 'HOST'));
    const youSuffix = escapeHTML(t('youParentheticalLabel', '(you)'));
    const speakingLabel = escapeHTML(t('speakingStatusLabel', 'Speaking'));
    const muteBtn = escapeHTML(t('muteActionBtn', 'Mute'));
    const promoteBtn = escapeHTML(t('promoteMicActionBtn', 'Mic'));
    const banBtn = escapeHTML(t('banActionBtn', 'Ban'));

    list.innerHTML = participants
      .map((p) => {
        const isMe = p.uid === auth.currentUser?.uid;
        const showHostActions = isHost && !isMe;
        const uidSafe = escapeHTML(p.uid || p.id || '');

        const tierName = p.tier || 'citizen';
        const badgeHtml =
          typeof renderWitnessAuthorBadge === 'function'
            ? renderWitnessAuthorBadge(tierName, p.isVerified, p.isFounder)
            : `<span class="text-[10px] uppercase px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 font-medium">${escapeHTML(tierName)}</span>`;

        return `
      <div class="flex items-center gap-3 p-2 rounded-xl hover:bg-zinc-800/60 transition group">
        <div class="w-9 h-9 rounded-full bg-zinc-700 flex items-center justify-center text-sm font-bold overflow-hidden shrink-0">
          ${
            p.photoURL
              ? `<img src="${escapeHTML(p.photoURL)}" class="w-full h-full object-cover" alt="">`
              : escapeHTML((p.displayName || '?')[0] || '?')
          }
        </div>
        <div class="min-w-0 flex-1">
          <div class="text-sm font-medium truncate flex items-center gap-1.5">
            ${escapeHTML(p.displayName || citizenLabel)}
            ${p.isHost ? `<span class="text-[10px] bg-amber-500/20 text-amber-400 px-1.5 py-0.5 rounded">${hostBadge}</span>` : ''}
            ${isMe ? `<span class="text-[10px] text-zinc-500">${youSuffix}</span>` : ''}
          </div>
          <div class="mt-0.5 flex items-center gap-1.5">${badgeHtml}</div>
        </div>
        ${p.handRaised ? '<span class="text-amber-400 text-sm" aria-hidden="true">✋</span>' : ''}
        ${p.isSpeaking ? `<span class="text-sky-400 text-xs font-medium">${speakingLabel}</span>` : ''}
        ${
          showHostActions
            ? `
          <div class="hidden group-hover:flex gap-1 shrink-0">
            <button type="button" class="text-[10px] px-1.5 py-0.5 rounded bg-zinc-700" onclick="window.hostAction('${uidSafe}','mute')">${muteBtn}</button>
            <button type="button" class="text-[10px] px-1.5 py-0.5 rounded bg-zinc-700" onclick="window.hostAction('${uidSafe}','promote')">${promoteBtn}</button>
            <button type="button" class="text-[10px] px-1.5 py-0.5 rounded bg-red-900/50 text-red-300" onclick="window.hostAction('${uidSafe}','remove')">✕</button>
            <button type="button" class="text-[10px] px-1.5 py-0.5 rounded bg-red-900/80 text-red-200" onclick="window.hostAction('${uidSafe}','ban')">${banBtn}</button>
          </div>`
            : ''
        }
      </div>`;
      })
      .join('');

    const speakers = participants.filter((p) => p.isSpeaking);
    if (!speakers.length) {
      speakersArea.innerHTML = `
        <div class="col-span-full text-center text-zinc-500 py-16">
          <div class="text-5xl mb-3 opacity-60" aria-hidden="true">🎤</div>
          <p class="font-medium">${escapeHTML(t('noOneSpeakingYetTitle', 'No one is speaking yet'))}</p>
          <p class="text-sm mt-1 text-zinc-600">${escapeHTML(t('holdMicToTakeStageHint', 'Hold the mic to take the stage'))}</p>
        </div>`;
    } else {
      speakersArea.innerHTML = speakers
        .map((s) => {
          const speakerTier = s.tier || 'citizen';
          const speakerBadgeHtml =
            typeof renderWitnessAuthorBadge === 'function'
              ? renderWitnessAuthorBadge(speakerTier, s.isVerified, s.isFounder)
              : `<span class="text-[10px] uppercase px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 font-medium">${escapeHTML(speakerTier)}</span>`;

          return `
        <div class="flex flex-col items-center p-4 rounded-2xl bg-sky-500/10 border border-sky-500/30 stage-glow">
          <div class="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-zinc-700 flex items-center justify-center text-xl font-bold mb-2 overflow-hidden speaking-ring">
            ${
              s.photoURL
                ? `<img src="${escapeHTML(s.photoURL)}" class="w-full h-full object-cover" alt="">`
                : escapeHTML((s.displayName || '?')[0] || '?')
            }
          </div>
          <div class="font-medium text-sm text-center truncate w-full">${escapeHTML(s.displayName || citizenLabel)}</div>
          <div class="mt-1">${speakerBadgeHtml}</div>
          <div class="text-xs text-sky-400 mt-1 font-medium">${speakingLabel}</div>
          ${s.isHost ? `<div class="text-[10px] text-amber-400 mt-0.5">${hostBadge}</div>` : ''}
        </div>`;
        })
        .join('');
    }
  }
}

function listenAndRenderRoomModeration(roomId) {
  const roomRef = doc(db, 'liveRooms', roomId);
  if (activeRoomUnsubscribe) activeRoomUnsubscribe();

  activeRoomUnsubscribe = onSnapshot(roomRef, (snap) => {
    if (!snap.exists()) return;
    currentRoomData = { id: snap.id, ...snap.data() };

    const currentUid = auth.currentUser?.uid;
    if (currentUid && currentRoomData.bannedUsers?.includes(currentUid)) {
      if (typeof showToast === 'function') {
        showToast(t('expelledBannedFromStageToast', '🚫 You have been expelled and banned from this stage'), 'error');
      }
      window.leaveCurrentRoom();
      return;
    }

    renderRoomAdminPanel(currentRoomData);
    renderInRoomInviteUI(currentRoomData);
  });

  if (!roomAdminChromeWired) {
    roomAdminChromeWired = true;
    document.getElementById('openRoomAdminBtn')?.addEventListener('click', () => {
      document.getElementById('roomAdminModal')?.classList.remove('hidden');
      document.getElementById('roomAdminModal')?.classList.add('flex');
    });
    document.getElementById('closeRoomAdminModalBtn')?.addEventListener('click', () => {
      document.getElementById('roomAdminModal')?.classList.add('hidden');
      document.getElementById('roomAdminModal')?.classList.remove('flex');
    });
  }

  document.getElementById('openRoomAdminBtn')?.addEventListener('click', () => {
    document.getElementById('roomAdminModal')?.classList.remove('hidden');
    document.getElementById('roomAdminModal')?.classList.add('flex');
  });
}

async function renderRoomAdminPanel(room) {
  const currentUid = auth.currentUser?.uid;
  const roomIsHost = isHost || room.hostUid === currentUid || room.createdBy === currentUid;

  const pendingContainer = document.getElementById('arenaPendingList');
  const pendingCountEl = document.getElementById('arenaPendingCount');
  const pending = room.pendingRequests || [];
  if (pendingCountEl) pendingCountEl.textContent = pending.length;

  const bannedContainer = document.getElementById('arenaBannedList');
  const bannedCountEl = document.getElementById('arenaBannedCount');
  const banned = room.bannedUsers || [];
  if (bannedCountEl) bannedCountEl.textContent = banned.length;

  const allUids = [...new Set([...pending, ...banned])];
  let profiles = {};
  try {
    profiles = await getPublicProfiles(allUids);
  } catch (e) {
    console.warn('[LiveArena] profile fetch failed', e);
  }

  if (pendingContainer) {
    if (pending.length === 0) {
      pendingContainer.innerHTML = `<div class="p-3 text-center text-xs text-zinc-500 rounded-xl bg-zinc-900/40 border border-zinc-800">${escapeHTML(t('noPendingRequestsText', 'No pending requests'))}</div>`;
    } else {
      pendingContainer.innerHTML = pending
        .map((uid) => {
          const p = profiles[uid] || { displayName: uid.slice(0, 10) + '…', photoURL: null };
          const chip = profileChipHtml(p, escapeHTML);
          return `
        <div class="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-900/90 p-2.5 text-xs gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-zinc-700 text-[10px]">
              ${chip.avatarInner}
            </div>
            <span class="truncate text-zinc-300 font-medium">${chip.name}</span>
          </div>
          ${
            roomIsHost
              ? `<div class="flex gap-2 shrink-0">
              <button type="button" class="approve-speak-btn px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 font-semibold" data-uid="${escapeHTML(uid)}">${escapeHTML(t('grantMicBtn', 'Grant Mic'))}</button>
              <button type="button" class="reject-speak-btn px-2.5 py-1 rounded-lg bg-zinc-800 text-zinc-400 hover:bg-zinc-700" data-uid="${escapeHTML(uid)}">${escapeHTML(t('declineBtn', 'Decline'))}</button>
            </div>`
              : `<span class="text-zinc-500 shrink-0">${escapeHTML(t('pendingHostApprovalLabel', 'Pending Host Approval'))}</span>`
          }
        </div>`;
        })
        .join('');

      pendingContainer.querySelectorAll('.approve-speak-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const targetUid = btn.dataset.uid;
          try {
            await updateDoc(doc(db, 'liveRooms', room.id), {
              pendingRequests: arrayRemove(targetUid),
              speakers: arrayUnion(targetUid)
            });
            try {
              await updateDoc(doc(db, 'liveRooms', room.id, 'participants', targetUid), {
                handRaised: false,
                isMuted: false
              });
            } catch (_) {}
            if (typeof showToast === 'function') showToast(t('micGrantedToast', 'Mic granted'), 'success');
          } catch (err) {
            console.error(err);
            if (typeof showToast === 'function') showToast(t('couldNotGrantMicToast', 'Could not grant mic'), 'error');
          }
        });
      });

      pendingContainer.querySelectorAll('.reject-speak-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await updateDoc(doc(db, 'liveRooms', room.id), {
              pendingRequests: arrayRemove(btn.dataset.uid)
            });
            if (typeof showToast === 'function') showToast(t('requestDeclinedToast', 'Request declined'), 'info');
          } catch (err) {
            console.error(err);
            if (typeof showToast === 'function') showToast(t('couldNotDeclineToast', 'Could not decline'), 'error');
          }
        });
      });
    }
  }

  if (bannedContainer) {
    if (banned.length === 0) {
      bannedContainer.innerHTML = `<div class="p-3 text-center text-xs text-zinc-500 rounded-xl bg-zinc-900/40 border border-zinc-800">${escapeHTML(t('noBannedUsersText', 'No banned users'))}</div>`;
    } else {
      bannedContainer.innerHTML = banned
        .map((uid) => {
          const p = profiles[uid] || { displayName: uid.slice(0, 10) + '…', photoURL: null };
          const chip = profileChipHtml(p, escapeHTML);
          return `
        <div class="flex items-center justify-between rounded-xl border border-red-500/20 bg-red-950/20 p-2.5 text-xs gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-zinc-700 text-[10px]">
              ${chip.avatarInner}
            </div>
            <span class="truncate text-red-300 font-medium">${chip.name} <span class="text-red-500/80">${escapeHTML(t('bannedParentheticalLabel', '(Banned)'))}</span></span>
          </div>
          ${
            roomIsHost
              ? `<button type="button" class="unban-user-btn px-2.5 py-1 rounded-lg bg-zinc-800 text-zinc-300 hover:bg-zinc-700 shrink-0" data-uid="${escapeHTML(uid)}">${escapeHTML(t('unbanBtn', 'Unban'))}</button>`
              : ''
          }
        </div>`;
        })
        .join('');

      bannedContainer.querySelectorAll('.unban-user-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await updateDoc(doc(db, 'liveRooms', room.id), {
              bannedUsers: arrayRemove(btn.dataset.uid)
            });
            if (typeof showToast === 'function') showToast(t('userUnbannedToast', 'User unbanned'), 'success');
          } catch (err) {
            console.error(err);
            if (typeof showToast === 'function') showToast(t('couldNotUnbanToast', 'Could not unban'), 'error');
          }
        });
      });
    }
  }
}

function renderInRoomInviteUI(room) {
  const linkInput = document.getElementById('roomInviteLinkInput');
  const codeInput = document.getElementById('roomInviteCodeInput');

  if (linkInput) {
    linkInput.value = `${window.location.origin}${window.location.pathname}?room=${room.id}`;
  }
  if (codeInput) {
    codeInput.value = (room.id || '').substring(0, 8).toUpperCase();
  }

  const copyLinkBtn = document.getElementById('copyRoomInviteBtn');
  const copyCodeBtn = document.getElementById('copyRoomCodeBtn');

  if (copyLinkBtn && !copyLinkBtn.dataset.wired) {
    copyLinkBtn.dataset.wired = '1';
    copyLinkBtn.addEventListener('click', async () => {
      const v = document.getElementById('roomInviteLinkInput')?.value;
      if (v) {
        await navigator.clipboard.writeText(v);
        if (typeof showToast === 'function') showToast(t('inviteLinkCopiedToast', 'Invite link copied!'), 'success');
      }
    });
  }
  if (copyCodeBtn && !copyCodeBtn.dataset.wired) {
    copyCodeBtn.dataset.wired = '1';
    copyCodeBtn.addEventListener('click', async () => {
      const v = document.getElementById('roomInviteCodeInput')?.value;
      if (v) {
        await navigator.clipboard.writeText(v);
        if (typeof showToast === 'function') showToast(t('inviteCodeCopiedToast', 'Invite code copied!'), 'success');
      }
    });
  }
}

function wireDropEvidenceModal(roomId) {
  const dropModal = document.getElementById('dropEvidenceModal');
  const dropBtn = document.getElementById('dropEvidenceBtn');
  const closeDropBtn = document.getElementById('closeDropEvidenceBtn');
  const confirmDropBtn = document.getElementById('confirmDropEvidenceBtn');
  const noteInput = document.getElementById('dropEvidenceNote');
  const photoInput = document.getElementById('dropEvidencePhoto');
  const audioInput = document.getElementById('dropEvidenceAudio');
  const fileNameEl = document.getElementById('dropEvidenceFileName');

  let selectedDropFile = null;

  dropBtn?.addEventListener('click', () => {
    if (typeof requireAuth === 'function' && !requireAuth(t('signInToDropEvidencePrompt', 'Sign in to drop evidence'))) return;
    dropModal?.classList.remove('hidden');
  });

  closeDropBtn?.addEventListener('click', () => {
    dropModal?.classList.add('hidden');
    selectedDropFile = null;
    if (noteInput) noteInput.value = '';
    if (fileNameEl) fileNameEl.textContent = '';
    if (photoInput) photoInput.value = '';
    if (audioInput) audioInput.value = '';
  });

  photoInput?.addEventListener('change', (e) => {
    selectedDropFile = e.target.files?.[0] || null;
    if (fileNameEl) fileNameEl.textContent = selectedDropFile ? `📷 ${selectedDropFile.name}` : '';
    if (audioInput) audioInput.value = '';
  });

  audioInput?.addEventListener('change', (e) => {
    selectedDropFile = e.target.files?.[0] || null;
    if (fileNameEl) fileNameEl.textContent = selectedDropFile ? `🎤 ${selectedDropFile.name}` : '';
    if (photoInput) photoInput.value = '';
  });

  confirmDropBtn?.addEventListener('click', async () => {
    if (typeof requireAuth === 'function' && !requireAuth()) return;
    if (!safeRateLimit('upload', RL.upload)) return;

    const note = (noteInput?.value || '').trim();
    if (!note && !selectedDropFile) {
      if (typeof showToast === 'function') {
        showToast(t('addNoteOrMediaToast', 'Add a note or attach a photo/audio'), 'warning');
      }
      return;
    }

    confirmDropBtn.disabled = true;
    confirmDropBtn.textContent = t('sealingStatusText', 'Sealing…');

    try {
      let mediaUrl = null;
      let mediaType = null;
      let mediaHash = null;

      if (selectedDropFile) {
        const { uploadMedia } = await import('./upload.js');
        if (typeof computeSHA256 === 'function') {
          mediaHash = await computeSHA256(selectedDropFile);
        }
        mediaType = selectedDropFile.type.startsWith('audio/') ? 'audio' : 'image';
        mediaUrl = await uploadMedia(
          selectedDropFile,
          mediaType === 'audio' ? 'corroborations/audio' : 'corroborations/images'
        );
      }

      const citizenLabel = t('citizenRoleLabel', 'Citizen');
      await addDoc(collection(db, 'liveRooms', roomId, 'evidenceDrops'), {
        droppedBy: auth.currentUser.uid,
        displayName: auth.currentUser.displayName || citizenLabel,
        note: note || null,
        mediaUrl,
        mediaType,
        mediaHash,
        roomId,
        createdAt: serverTimestamp()
      });

      if (currentRoomData?.groupId) {
        try {
          await addDoc(collection(db, 'group_evidence'), {
            groupId: currentRoomData.groupId,
            name: selectedDropFile
              ? selectedDropFile.name
              : t('arenaDropNamePrefix', 'Arena Drop: {note}', {
                  note: (note || t('noteLabel', 'note')).substring(0, 40)
                }),
            size: selectedDropFile ? `${selectedDropFile.size} B` : '0 B',
            sizeBytes: selectedDropFile ? selectedDropFile.size : 0,
            mimeType: selectedDropFile ? selectedDropFile.type : 'text/plain',
            hash: mediaHash || null,
            hashAlg: mediaHash ? 'SHA-256' : null,
            url: mediaUrl || null,
            storagePath: mediaUrl
              ? mediaUrl.replace('https://media.vocalwitness.com/', '')
              : null,
            status: mediaUrl
              ? t('sealedArenaGroupLockerStatus', 'Sealed (Live Arena → group locker)')
              : t('liveArenaNoteNoMediaStatus', 'Live Arena note (no media)'),
            depositedBy: auth.currentUser.uid,
            source: 'live-arena',
            liveRoomId: roomId,
            createdAt: serverTimestamp()
          });
        } catch (groupErr) {
          console.warn('[Drop Evidence] group locker write skipped:', groupErr?.message || groupErr);
        }
      }

      if (typeof showToast === 'function') {
        showToast(t('evidenceSealedDroppedToast', '🛡️ Evidence sealed and dropped'), 'success');
      }
      dropModal?.classList.add('hidden');
      selectedDropFile = null;
      if (noteInput) noteInput.value = '';
      if (fileNameEl) fileNameEl.textContent = '';
      if (photoInput) photoInput.value = '';
      if (audioInput) audioInput.value = '';
    } catch (err) {
      console.error('[Drop Evidence]', err);
      const msg =
        err?.code === 'permission-denied'
          ? t('dropEvidencePermissionDeniedToast', 'Permission denied — check you are signed in and the room is live')
          : err?.message || t('failedToDropEvidenceToast', 'Failed to drop evidence');
      if (typeof showToast === 'function') showToast(msg, 'error');
    } finally {
      confirmDropBtn.disabled = false;
      confirmDropBtn.innerHTML = `<span aria-hidden="true">🛡️</span> ${escapeHTML(t('sealEvidenceForRoomBtn', 'Seal Evidence for this Room'))}`;
    }
  });
}
// ========== LIVEKIT ==========
async function connectToLiveKit(roomId) {
  try {
    if (livekitRoom) {
      try {
        await livekitRoom.disconnect();
      } catch (_) {}
      livekitRoom = null;
    }

    const functions = getFunctions(app, 'us-central1');
    const getToken = httpsCallable(functions, 'getLiveKitToken');

    const result = await getToken({
      roomName: roomId,
      participantName: auth.currentUser?.displayName || t('citizenRoleLabel', 'Citizen')
    });

    const { token, url } = result.data || {};
    if (!token || !url) {
      throw new Error('Missing LiveKit token or URL from server');
    }

    livekitRoom = new Room({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults: {
        autoGainControl: true,
        echoCancellation: true,
        noiseSuppression: true
      }
    });

    livekitRoom.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === Track.Kind.Audio) {
        const audioEl = track.attach();
        audioEl.id = `audio-${participant.identity}`;
        audioEl.autoplay = true;
        document.body.appendChild(audioEl);
      }
    });

    livekitRoom.on(RoomEvent.TrackUnsubscribed, (track) => {
      track.detach().forEach((el) => el.remove());
    });

    livekitRoom.on(RoomEvent.Disconnected, () => {
      console.log('[LiveKit] disconnected');
    });

    await livekitRoom.connect(url, token);
    console.log('Connected to LiveKit:', roomId);
    if (typeof showToast === 'function') {
      showToast(t('voiceConnectedReadyToast', 'Voice connected – ready to speak'), 'success');
    }
  } catch (err) {
    console.error('LiveKit connect error:', err);
    if (typeof showToast === 'function') {
      showToast(t('couldNotConnectVoiceToast', 'Could not connect voice channel'), 'error');
    }
  }
}

async function startSpeaking() {
  if (!livekitRoom || isSpeaking) return;

  if (livekitRoom.state !== 'connected') {
    if (typeof showToast === 'function') {
      showToast(t('voiceNotReadyToast', 'Voice channel not ready yet – wait a moment'), 'warning');
    }
    return;
  }

  try {
    localAudioTrack = await createLocalAudioTrack({
      name: 'microphone',
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    });
    await livekitRoom.localParticipant.publishTrack(localAudioTrack);

    isSpeaking = true;

    if (myParticipantDocId && currentRoomId) {
      await updateDoc(doc(db, 'liveRooms', currentRoomId, 'participants', myParticipantDocId), {
        isSpeaking: true
      });
      try {
        await updateDoc(doc(db, 'liveRooms', currentRoomId), {
          lastActivityAt: serverTimestamp()
        });
      } catch (_) {}
    }

    const talkBtn = document.getElementById('pushToTalkBtn');
    const status = document.getElementById('talkStatus');
    if (talkBtn) {
      talkBtn.classList.add('ring-4', 'ring-red-500', 'scale-110', 'shadow-red-500/40', 'ptt-live');
    }
    if (status) {
      status.textContent = t('youAreLiveSpeakClearlyStatus', '🔴 YOU ARE LIVE – Speak clearly');
      status.classList.add('text-red-400');
    }
  } catch (err) {
    console.error('Failed to start speaking:', err);
    if (typeof showToast === 'function') {
      showToast(t('micAccessDeniedToast', 'Microphone access denied or failed'), 'error');
    }
    try {
      if (localAudioTrack) {
        localAudioTrack.stop();
        localAudioTrack = null;
      }
    } catch (_) {}
    isSpeaking = false;
  }
}

async function stopSpeaking() {
  if (!isSpeaking) return;

  try {
    if (localAudioTrack && livekitRoom) {
      await livekitRoom.localParticipant.unpublishTrack(localAudioTrack);
      localAudioTrack.stop();
    }
  } catch (e) {
    console.warn('stopSpeaking cleanup:', e);
  }

  localAudioTrack = null;
  isSpeaking = false;

  if (myParticipantDocId && currentRoomId) {
    try {
      await updateDoc(doc(db, 'liveRooms', currentRoomId, 'participants', myParticipantDocId), {
        isSpeaking: false
      });
      try {
        await updateDoc(doc(db, 'liveRooms', currentRoomId), {
          lastActivityAt: serverTimestamp()
        });
      } catch (_) {}
    } catch (e) {
      console.warn(e);
    }
  }

  const talkBtn = document.getElementById('pushToTalkBtn');
  const status = document.getElementById('talkStatus');
  if (talkBtn) {
    talkBtn.classList.remove('ring-4', 'ring-red-500', 'scale-110', 'shadow-red-500/40', 'ptt-live');
  }
  if (status) {
    status.textContent = t('holdToSpeakReleaseToStopHint', 'Hold to speak • Release to stop');
    status.classList.remove('text-red-400');
  }
}

// ========== WIRE IN-ROOM CONTROLS (fresh DOM each join) ==========
function wireActiveRoomControls(roomId) {
  connectToLiveKit(roomId);

  const talkBtn = document.getElementById('pushToTalkBtn');
  if (talkBtn) {
    talkBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      startSpeaking();
    });
    talkBtn.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        startSpeaking();
      },
      { passive: false }
    );
    talkBtn.addEventListener('mouseup', stopSpeaking);
    talkBtn.addEventListener('mouseleave', stopSpeaking);
    talkBtn.addEventListener('touchend', stopSpeaking);
    talkBtn.addEventListener('touchcancel', stopSpeaking);
  }

  document.getElementById('raiseHandBtn')?.addEventListener('click', async () => {
    if (!myParticipantDocId || !currentRoomId) return;
    try {
      const ref = doc(db, 'liveRooms', currentRoomId, 'participants', myParticipantDocId);
      const snap = await getDoc(ref);
      const currentlyRaised = snap.data()?.handRaised || false;
      await updateDoc(ref, { handRaised: !currentlyRaised });
      if (!currentlyRaised) {
        try {
          await updateDoc(doc(db, 'liveRooms', currentRoomId), {
            pendingRequests: arrayUnion(auth.currentUser.uid)
          });
        } catch (_) {}
      } else {
        try {
          await updateDoc(doc(db, 'liveRooms', currentRoomId), {
            pendingRequests: arrayRemove(auth.currentUser.uid)
          });
        } catch (_) {}
      }
      if (typeof showToast === 'function') {
        showToast(
          currentlyRaised
            ? t('handLoweredToast', 'Hand lowered')
            : t('handRaisedWaitingHostToast', 'Hand raised – waiting for host'),
          'info'
        );
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('couldNotUpdateHandToast', 'Could not update hand'), 'error');
      }
    }
  });

  document.querySelectorAll('.room-react-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (typeof requireAuth === 'function' && !requireAuth(t('signInToReactPrompt', 'Sign in to react'))) return;
      const type = btn.dataset.reaction;
      if (!type || !['clap', 'fire', 'like', 'dislike'].includes(type)) return;
      if (!safeRateLimit('live_reaction', RL.live_reaction)) return;

      const uid = auth.currentUser?.uid;
      if (!uid || !roomId) return;

      const partRef = doc(db, 'liveRooms', roomId, 'participants', uid);
      const roomRef = doc(db, 'liveRooms', roomId);

      try {
        const partSnap = await getDoc(partRef);
        const mine = { ...(partSnap.exists() ? partSnap.data()?.myReactions || {} : {}) };
        const wasOn = !!mine[type];
        const nowOn = !wasOn;
        mine[type] = nowOn;

        await updateDoc(partRef, { myReactions: mine });

        await updateDoc(roomRef, {
          [`reactions.${type}`]: increment(nowOn ? 1 : -1),
          lastActivityAt: serverTimestamp()
        });

        setReactBtnActive(btn, nowOn);
        if (nowOn) spawnFloatingReaction(btn.textContent.trim());
      } catch (err) {
        console.error('[LiveArena] reaction toggle', err);
        if (typeof showToast === 'function') {
          showToast(t('couldNotUpdateReactionToast', 'Could not update reaction'), 'error');
        }
      }
    });
  });

  syncMyReactionButtons(roomId);
  const shareHandler = async () => {
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(roomId)}`;
    const title =
      document.querySelector('#activeRoomView h2')?.textContent?.trim() ||
      t('liveArenaShareTitle', 'Live Arena – VocalWitness');
    const text = t('liveArenaShareText', "I'm in a live witness room on VocalWitness: {title}", { title });

    if (navigator.share) {
      try {
        await navigator.share({ title, text, url: shareUrl });
        return;
      } catch (_) {}
    }
    openRoomShareMenu(shareUrl, title, text);
  };

  document.getElementById('shareRoomBtn')?.addEventListener('click', shareHandler);
  document.getElementById('shareRoomBtnTop')?.addEventListener('click', shareHandler);

  document.getElementById('corroborateBtn')?.addEventListener('click', async () => {
    if (typeof requireAuth === 'function' && !requireAuth()) return;
    try {
      const corrRef = doc(db, 'liveRooms', roomId, 'corroborations', auth.currentUser.uid);
      const existing = await getDoc(corrRef);
      if (existing.exists()) {
        if (typeof showToast === 'function') {
          showToast(t('alreadyCorroboratedRoomToast', 'You already corroborated this room'), 'info');
        }
        return;
      }
      await setDoc(corrRef, {
        uid: auth.currentUser.uid,
        displayName: auth.currentUser.displayName || t('citizenRoleLabel', 'Citizen'),
        createdAt: serverTimestamp()
      });
      if (typeof showToast === 'function') {
        showToast(t('corroborationRecordedToast', '✅ Corroboration recorded'), 'success');
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('couldNotRecordCorroborationToast', 'Could not record corroboration'), 'error');
      }
    }
  });

  document.getElementById('sealBtn')?.addEventListener('click', async () => {
    if (typeof requireAuth === 'function' && !requireAuth()) return;
    try {
      await addDoc(collection(db, 'liveRooms', roomId, 'sealedSegments'), {
        sealedBy: auth.currentUser.uid,
        displayName: auth.currentUser.displayName || t('citizenRoleLabel', 'Citizen'),
        sealedAt: serverTimestamp(),
        note: t('segmentSealedNote', 'Segment sealed for public record')
      });
      if (typeof showToast === 'function') {
        showToast(t('segmentSealedLedgerToast', '🛡️ Segment sealed to ledger'), 'success');
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('couldNotSealSegmentToast', 'Could not seal segment'), 'error');
      }
    }
  });

  document.getElementById('muteAllBtn')?.addEventListener('click', async () => {
    if (!isHost || !currentRoomId) return;
    try {
      const snap = await getDocs(collection(db, 'liveRooms', currentRoomId, 'participants'));
      await Promise.all(
        snap.docs.map((d) => {
          if (d.id === auth.currentUser?.uid) return Promise.resolve();
          return updateDoc(d.ref, {
            isSpeaking: false,
            handRaised: false,
            isMuted: true
          }).catch(() => {});
        })
      );
      if (typeof showToast === 'function') {
        showToast(t('allParticipantsMutedToast', 'All participants muted'), 'success');
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('muteAllFailedToast', 'Mute all failed'), 'error');
      }
    }
  });

  document.getElementById('unmuteAllBtn')?.addEventListener('click', async () => {
    if (!isHost || !currentRoomId) return;
    try {
      const snap = await getDocs(collection(db, 'liveRooms', currentRoomId, 'participants'));
      await Promise.all(
        snap.docs.map((d) => updateDoc(d.ref, { isMuted: false }).catch(() => {}))
      );
      if (typeof showToast === 'function') {
        showToast(t('allParticipantsUnmutedToast', 'All participants unmuted'), 'success');
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('unmuteAllFailedToast', 'Unmute all failed'), 'error');
      }
    }
  });

  document.getElementById('lowerHandsBtn')?.addEventListener('click', async () => {
    if (!isHost || !currentRoomId) return;
    try {
      await updateDoc(doc(db, 'liveRooms', currentRoomId), { pendingRequests: [] });
      const snap = await getDocs(collection(db, 'liveRooms', currentRoomId, 'participants'));
      await Promise.all(
        snap.docs.map((d) => updateDoc(d.ref, { handRaised: false }).catch(() => {}))
      );
      if (typeof showToast === 'function') {
        showToast(t('allHandsLoweredToast', 'All hands lowered'), 'info');
      }
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('couldNotLowerHandsToast', 'Could not lower hands'), 'error');
      }
    }
  });

  document.getElementById('closeStageBtn')?.addEventListener('click', async () => {
    if (!isHost) return;
    if (
      !confirm(
        t(
          'endStageConfirmPrompt',
          'End stage session and seal a record into the linked group evidence locker (if any)?'
        )
      )
    ) {
      return;
    }

    try {
      if (currentRoomData?.groupId) {
        const sessionSummary = `Stage Concluded: ${currentRoomData.title || roomId}\nHost: ${currentRoomData.hostUid || ''}\nRoom: ${roomId}`;
        const encoder = new TextEncoder();
        const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(sessionSummary));
        const hashHex = Array.from(new Uint8Array(hashBuffer))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');

        await addDoc(collection(db, 'group_evidence'), {
          groupId: currentRoomData.groupId,
          name: t('transcriptRecordName', 'Transcript: {title}', {
            title: currentRoomData.title || roomId
          }),
          size: `${sessionSummary.length} B`,
          sizeBytes: sessionSummary.length,
          mimeType: 'text/plain',
          hash: hashHex,
          hashAlg: 'SHA-256',
          url: null,
          storagePath: null,
          status: t('liveArenaStageRecordStatus', 'Live Arena Stage Record'),
          depositedBy: auth.currentUser.uid,
          source: 'live-arena-stage-end',
          liveRoomId: roomId,
          createdAt: serverTimestamp()
        });
      }

      await updateDoc(doc(db, 'liveRooms', roomId), {
        isLive: false,
        status: 'ended',
        lastActivityAt: serverTimestamp()
      });

      if (typeof showToast === 'function') {
        showToast(t('stageEndedEvidenceSealedToast', 'Stage ended & evidence sealed'), 'success');
      }
      window.leaveCurrentRoom();
    } catch (err) {
      console.error(err);
      if (typeof showToast === 'function') {
        showToast(t('failedToCloseStageToast', 'Failed to close stage'), 'error');
      }
    }
  });
}

// ========== HOST ACTIONS ==========
window.hostAction = async function (uid, action) {
  if (!isHost || !currentRoomId || !uid) return;
  const ref = doc(db, 'liveRooms', currentRoomId, 'participants', uid);

  try {
    if (action === 'mute') {
      await updateDoc(ref, { isSpeaking: false, handRaised: false });
      if (typeof showToast === 'function') showToast(t('participantMutedToast', 'Participant muted'), 'info');
    } else if (action === 'promote') {
      await updateDoc(ref, { isMuted: false, handRaised: false });
      await updateDoc(doc(db, 'liveRooms', currentRoomId), {
        speakers: arrayUnion(uid),
        pendingRequests: arrayRemove(uid)
      });
      if (typeof showToast === 'function') {
        showToast(t('participantPromotedToast', 'Participant promoted to speak'), 'success');
      }
    } else if (action === 'remove') {
      await deleteDoc(ref);
      try {
        await updateDoc(doc(db, 'liveRooms', currentRoomId), {
          speakers: arrayRemove(uid),
          pendingRequests: arrayRemove(uid),
          participants: arrayRemove(uid),
          lastActivityAt: serverTimestamp()
        });
      } catch (_) {}
      if (typeof showToast === 'function') showToast(t('participantRemovedToast', 'Participant removed'), 'info');
    } else if (action === 'ban') {
      await deleteDoc(ref);
      await updateDoc(doc(db, 'liveRooms', currentRoomId), {
        bannedUsers: arrayUnion(uid),
        speakers: arrayRemove(uid),
        pendingRequests: arrayRemove(uid),
        participants: arrayRemove(uid),
        lastActivityAt: serverTimestamp()
      });
      if (typeof showToast === 'function') {
        showToast(t('userExpelledBannedToast', '🚫 User expelled and banned'), 'warning');
      }
    }
  } catch (err) {
    console.error(err);
    if (typeof showToast === 'function') showToast(t('hostActionFailedToast', 'Action failed'), 'error');
  }
};

// ========== LEAVE ROOM ==========
window.leaveCurrentRoom = async function (silent = false) {
  const leavingId = currentRoomId;

  try {
    if (isSpeaking) await stopSpeaking();
  } catch (_) {}
  if (livekitRoom) {
    try {
      await livekitRoom.disconnect();
    } catch (_) {}
    livekitRoom = null;
  }
  if (localAudioTrack) {
    try {
      localAudioTrack.stop();
    } catch (_) {}
    localAudioTrack = null;
  }
  isSpeaking = false;

  document.querySelectorAll('[id^="audio-"]').forEach((el) => el.remove());
  if (participantsUnsubscribe) {
    try {
      participantsUnsubscribe();
    } catch (_) {}
    participantsUnsubscribe = null;
  }
  if (activeRoomUnsubscribe) {
    try {
      activeRoomUnsubscribe();
    } catch (_) {}
    activeRoomUnsubscribe = null;
  }
  if (window._corrUnsub) {
    try {
      window._corrUnsub();
    } catch (_) {}
    window._corrUnsub = null;
  }
  if (window._reactUnsub) {
    try {
      window._reactUnsub();
    } catch (_) {}
    window._reactUnsub = null;
  }

  if (leavingId && auth.currentUser) {
    try {
      const uid = auth.currentUser.uid;
      await deleteDoc(doc(db, 'liveRooms', leavingId, 'participants', uid));
      try {
        await updateDoc(doc(db, 'liveRooms', leavingId), {
          speakers: arrayRemove(uid),
          pendingRequests: arrayRemove(uid),
          participants: arrayRemove(uid),
          lastActivityAt: serverTimestamp()
        });
      } catch (_) {}
    } catch (e) {
      console.warn('leave cleanup:', e);
    }
  }

  currentRoomId = null;
  myParticipantDocId = null;
  isHost = false;
  currentRoomData = null;

  document.getElementById('activeRoomView')?.classList.add('hidden');
  const active = document.getElementById('activeRoomView');
  if (active) active.innerHTML = '';

  document.getElementById('lobbyView')?.classList.remove('hidden');
  history.pushState({}, '', window.location.pathname);

  if (!silent && typeof showToast === 'function') {
    showToast(t('leftTheRoomToast', 'Left the room'), 'info');
  }
};

// ========== SHARE + FLOATING REACTIONS ==========
function spawnFloatingReaction(emoji) {
  const el = document.createElement('div');
  el.textContent = emoji;
  el.className = 'vw-float-react';
  el.style.cssText =
    'position:fixed;z-index:9998;font-size:28px;pointer-events:none;transition:transform 1s ease,opacity 1s ease;';
  el.style.left = `${35 + Math.random() * 30}%`;
  el.style.bottom = '18%';
  el.style.opacity = '1';
  el.style.transform = 'translateY(0)';
  document.body.appendChild(el);
  requestAnimationFrame(() => {
    el.style.transform = 'translateY(-140px)';
    el.style.opacity = '0';
  });
  setTimeout(() => el.remove(), 1100);
}

function openRoomShareMenu(shareUrl, title, text) {
  document.getElementById('vw-room-share-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'vw-room-share-menu';
  menu.className = 'fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 p-4';

  const encodedUrl = encodeURIComponent(shareUrl);
  const encodedText = encodeURIComponent(text);

  menu.innerHTML = `
    <div class="w-full max-w-sm rounded-2xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl">
      <div class="mb-4 flex items-center justify-between">
        <h3 class="text-base font-semibold text-white">${escapeHTML(t('shareThisLiveRoomTitle', 'Share this live room'))}</h3>
        <button type="button" data-share-close class="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white" aria-label="${escapeHTML(t('closeBtnAriaLabel', 'Close'))}">✕</button>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <button type="button" data-share="copy" class="rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-sky-500/50 transition"><span aria-hidden="true">🔗</span> ${escapeHTML(t('copyLinkBtnLabel', 'Copy link'))}</button>
        <button type="button" data-share="whatsapp" class="rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-sky-500/50 transition"><span aria-hidden="true">💬</span> ${escapeHTML(t('whatsappShareLabel', 'WhatsApp'))}</button>
        <button type="button" data-share="twitter" class="rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-sky-500/50 transition"><span aria-hidden="true">𝕏</span> ${escapeHTML(t('twitterShareLabel', 'Twitter / X'))}</button>
        <button type="button" data-share="telegram" class="rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-4 text-sm text-zinc-200 hover:border-sky-500/50 transition"><span aria-hidden="true">✈️</span> ${escapeHTML(t('telegramShareLabel', 'Telegram'))}</button>
      </div>
    </div>
  `;

  document.body.appendChild(menu);
  menu.addEventListener('click', (e) => {
    if (e.target === menu || e.target.closest('[data-share-close]')) menu.remove();
  });

  menu.querySelectorAll('[data-share]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const type = btn.getAttribute('data-share');
      menu.remove();
      if (type === 'copy') {
        try {
          await navigator.clipboard.writeText(shareUrl);
          if (typeof showToast === 'function') showToast(t('roomLinkCopiedToast', 'Room link copied'), 'success');
        } catch {
          if (typeof showToast === 'function') showToast(t('couldNotCopyLinkToast', 'Could not copy link'), 'error');
        }
        return;
      }
      const urls = {
        whatsapp: `https://wa.me/?text=${encodedText}%20${encodedUrl}`,
        twitter: `https://twitter.com/intent/tweet?url=${encodedUrl}&text=${encodedText}`,
        telegram: `https://t.me/share/url?url=${encodedUrl}&text=${encodedText}`
      };
      if (urls[type]) window.open(urls[type], '_blank', 'noopener,noreferrer');
    });
  });
}
