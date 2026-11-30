// js/witness-tab.js
// Witness Voice tab — sealed higher-trust reports + citizen reports section
// Batch 2: empty states include clear CTAs (no passive “waiting only”)

import { db } from './firebase-config.js';
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js';
import { loadVerifiedWitnesses } from './circle.js';
import { applyTranslations, t } from './i18n.js';

let witnessFilterWired = false;
let witnessReportsUnsub = null;
let citizenReportsUnsub = null;

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatDate(data) {
  if (data?.createdAt?.toDate) return data.createdAt.toDate().toLocaleString();
  if (data?.timestamp?.toDate) return data.timestamp.toDate().toLocaleString();
  if (typeof data?.createdAt === 'string') return new Date(data.createdAt).toLocaleString();
  return t('notAvailableShort', 'N/A');
}

/** Focus Square composer / publish path */
function openPublishComposer() {
  if (typeof window.switchTab === 'function') {
    try {
      window.switchTab('square');
    } catch (_) {}
  }
  if (typeof window.expandComposer === 'function') {
    try {
      window.expandComposer();
    } catch (_) {}
  }
  const input = document.getElementById('mainInput');
  if (input) {
    input.focus();
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    document.getElementById('btn-voice')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

/**
 * Create a reusable report card
 */
function createReportCard(data, options = {}) {
  const {
    badgeIcon = '🔬',
    badgeLabel = t('witnessVoiceBadgeLabel', 'Witness Voice'),
    badgeClass = 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
  } = options;

  const text = String(data.content || data.text || data.body || '');
  const uid = (data.authorId || data.author?.uid || data.uid || 'anon').toString();
  const dateStr = formatDate(data);
  const hasMedia = !!(data.audioUrl || data.imageUrl || data.videoUrl || data.mediaUrl);
  const idPrefix = escapeHtml(t('idShortPrefix', 'ID'));
  const mediaLabel = escapeHtml(t('mediaBadgeLabel', 'Media'));
  const sealedLabel = escapeHtml(t('sealedStatusLabel', 'Sealed'));

  const div = document.createElement('div');
  div.className = 'rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5 hover:border-amber-500/40 transition';
  div.innerHTML = `
    <div class="flex justify-between items-start mb-3 gap-3">
      <span class="text-[10px] font-medium ${badgeClass} px-2.5 py-1 rounded-full">
        <span aria-hidden="true">${escapeHtml(badgeIcon)}</span> ${escapeHtml(badgeLabel)}
      </span>
      <span class="text-xs text-zinc-500 shrink-0">${escapeHtml(dateStr)}</span>
    </div>

    <p class="text-zinc-100 leading-relaxed text-sm whitespace-pre-wrap">
      ${escapeHtml(text.slice(0, 520))}${text.length > 520 ? '…' : ''}
    </p>

    <div class="mt-4 pt-3 border-t border-zinc-800 flex items-center justify-between text-xs text-zinc-400">
      <div class="flex items-center gap-3">
        <span>${idPrefix}: ${escapeHtml(uid.slice(0, 8))}…</span>
        ${hasMedia ? `<span class="text-zinc-500"><span aria-hidden="true">📎</span> ${mediaLabel}</span>` : ''}
      </div>
      <span class="text-emerald-400 font-medium flex items-center gap-1">
        <span aria-hidden="true">🛡️</span> ${sealedLabel}
      </span>
    </div>
  `;
  return div;
}

/**
 * Load sealed Witness Voice / higher-trust reports
 */
export function loadHigherTrustReports() {
  const feed = document.getElementById('witness-reports-feed');
  if (!feed) return;

  feed.innerHTML = `
    <div class="py-12 text-center text-zinc-400">
      <div class="animate-pulse text-4xl mb-3" aria-hidden="true">🔬</div>
      <p>${escapeHtml(t('loadingSealedWitnessVoiceReportsText', 'Loading sealed Witness Voice reports…'))}</p>
    </div>`;

  if (typeof witnessReportsUnsub === 'function') {
    witnessReportsUnsub();
    witnessReportsUnsub = null;
  }

  const q = query(
    collection(db, 'testimonies'),
    where('channel', 'in', ['witness-voice', 'witness_voice']),
    orderBy('createdAt', 'desc'),
    limit(30)
  );

  witnessReportsUnsub = onSnapshot(
    q,
    (snapshot) => {
      if (snapshot.empty) {
        feed.innerHTML = `
          <div class="py-14 text-center text-zinc-500">
            <p class="text-4xl mb-3" aria-hidden="true">🛡️</p>
            <p class="font-medium text-zinc-300">${escapeHtml(t('noWitnessVoiceReportsTitle', 'No Witness Voice reports in the field yet.'))}</p>
            <p class="text-xs text-zinc-600 mt-1 max-w-sm mx-auto">
              ${escapeHtml(t('noWitnessVoiceReportsSubtitle', 'Be among the first to publish a cryptographically sealed observation.'))}
            </p>
            <button type="button" id="witness-empty-publish"
              class="mt-5 inline-flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/15 px-4 py-2.5 text-sm font-semibold text-amber-300 transition hover:bg-amber-500/25 active:scale-95">
              <span aria-hidden="true">🔬</span> ${escapeHtml(t('publishWitnessVoiceBtn', 'Publish Witness Voice'))}
            </button>
            <button type="button" id="witness-empty-square"
              class="mt-3 block mx-auto text-xs text-zinc-500 underline hover:text-zinc-300">
              ${escapeHtml(t('orSpeakCitizenOnSquareBtn', 'Or speak as a Citizen on the Square'))}
            </button>
          </div>`;

        document.getElementById('witness-empty-publish')?.addEventListener('click', () => {
          openPublishComposer();
        });
        document.getElementById('witness-empty-square')?.addEventListener('click', () => {
          openPublishComposer();
        });
        return;
      }

      feed.innerHTML = '';
      snapshot.forEach((docSnap) => {
        const data = { id: docSnap.id, ...docSnap.data() };
        feed.appendChild(
          createReportCard(data, {
            badgeIcon: '🔬',
            badgeLabel: t('witnessVoiceBadgeLabel', 'Witness Voice'),
            badgeClass: 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
          })
        );
      });
    },
    (err) => {
      console.error('[Witness Voice Reports]', err);
      feed.innerHTML = `
        <div class="py-10 text-center">
          <p class="text-red-400 text-sm mb-2">${escapeHtml(t('couldNotLoadSealedReportsError', 'Could not load sealed reports.'))}</p>
          <p class="text-xs text-zinc-500">${escapeHtml(t('checkIndexesOrRulesHint', 'Check Firestore indexes or security rules.'))}</p>
        </div>`;
    }
  );
}

/**
 * Load recent citizen reports (open channel)
 */
export function loadCitizenReports() {
  const feed = document.getElementById('citizen-reports-feed');
  if (!feed) return;

  feed.innerHTML = `
    <div class="py-10 text-center text-zinc-500">
      <div class="animate-pulse text-3xl mb-2" aria-hidden="true">🗣️</div>
      <p class="text-sm">${escapeHtml(t('loadingCitizenReportsText', 'Loading citizen reports…'))}</p>
    </div>`;

  if (typeof citizenReportsUnsub === 'function') {
    citizenReportsUnsub();
    citizenReportsUnsub = null;
  }

  const q = query(
    collection(db, 'testimonies'),
    where('channel', 'in', ['citizen-talk', 'citizen_talk', 'citizen-circle']),
    orderBy('createdAt', 'desc'),
    limit(12)
  );

  citizenReportsUnsub = onSnapshot(
    q,
    (snapshot) => {
      if (snapshot.empty) {
        feed.innerHTML = `
          <div class="py-10 text-center text-zinc-500">
            <p class="text-3xl mb-2" aria-hidden="true">🗣️</p>
            <p class="text-sm text-zinc-400">${escapeHtml(t('noCitizenReportsYetTitle', 'No citizen reports yet.'))}</p>
            <button type="button" id="citizen-empty-publish"
              class="mt-4 inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-sm font-bold text-black hover:bg-emerald-400 active:scale-95">
              ${escapeHtml(t('speakOnTheSquareBtn', 'Speak on the Square'))}
            </button>
          </div>`;
        document.getElementById('citizen-empty-publish')?.addEventListener('click', () => {
          openPublishComposer();
        });
        return;
      }

      feed.innerHTML = '';
      snapshot.forEach((docSnap) => {
        const data = { id: docSnap.id, ...docSnap.data() };
        feed.appendChild(
          createReportCard(data, {
            badgeIcon: '🗣️',
            badgeLabel: t('citizenReportBadgeLabel', 'Citizen Report'),
            badgeClass: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/20'
          })
        );
      });
    },
    (err) => {
      console.error('[Citizen Reports]', err);
      feed.innerHTML = `
        <p class="text-red-400 text-center py-6 text-sm">
          ${escapeHtml(t('couldNotLoadCitizenReportsError', 'Could not load citizen reports.'))}
        </p>`;
    }
  );
}

function setWitnessFilterActive(filter) {
  document.querySelectorAll('[data-witness-filter]').forEach((btn) => {
    const active = btn.getAttribute('data-witness-filter') === filter;
    btn.classList.toggle('border-amber-500', active);
    btn.classList.toggle('bg-amber-500/15', active);
    btn.classList.toggle('text-amber-300', active);
    btn.classList.toggle('border-zinc-700', !active);
    btn.classList.toggle('text-zinc-300', !active);
  });
}

function wireWitnessPeopleFilters() {
  if (witnessFilterWired) return;
  witnessFilterWired = true;

  document.querySelectorAll('[data-witness-filter]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const f = btn.getAttribute('data-witness-filter') || 'all';
      setWitnessFilterActive(f);
      loadVerifiedWitnesses(f).catch((err) =>
        console.error('[Witness] people filter failed', err)
      );
    });
  });
}

/**
 * Called when the Witness tab becomes active
 */
export function initWitnessTab() {
  loadHigherTrustReports();
  loadCitizenReports();
  wireWitnessPeopleFilters();
  setWitnessFilterActive('all');
  loadVerifiedWitnesses('all').catch((err) =>
    console.error('[Witness] people grid failed', err)
  );

  if (!window.__vwWitnessTabLangWired) {
    window.__vwWitnessTabLangWired = true;
    window.addEventListener('languageChanged', () => {
      applyTranslations();
      if (document.getElementById('witness-reports-feed')) {
        loadHigherTrustReports();
      }
      if (document.getElementById('citizen-reports-feed')) {
        loadCitizenReports();
      }
    });
  }
}

/**
 * Clean up listeners when leaving the tab
 */
export function destroyWitnessTab() {
  if (typeof witnessReportsUnsub === 'function') {
    witnessReportsUnsub();
    witnessReportsUnsub = null;
  }
  if (typeof citizenReportsUnsub === 'function') {
    citizenReportsUnsub();
    citizenReportsUnsub = null;
  }
}
