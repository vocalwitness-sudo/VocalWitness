// js/empty-square.js
import { applyTranslations, t } from './i18n.js';

function escapeHTML(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function renderEmptySquare(container) {
  if (!container) return;

  container.dataset.vwEmptySquare = '1';

  container.innerHTML = `
    <div id="vw-empty-square" class="flex flex-col items-center justify-center text-center px-6 py-14 max-w-md mx-auto">
      <div class="w-20 h-20 rounded-3xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-4xl mb-5 shadow-lg shadow-emerald-500/10" aria-hidden="true">
        🛡️
      </div>
      <h2 class="text-xl font-bold text-white tracking-tight mb-2">
        ${escapeHTML(t('emptySquareTitle', 'The Square is waiting for the first sealed citizen report'))}
      </h2>
      <p class="text-sm text-zinc-400 leading-relaxed mb-6">
        ${escapeHTML(
          t(
            'emptySquareDescription',
            'Be the first to publish a first-hand sealed report. Media is hashed on your device with client-side SHA-256. Once sealed, it stays verifiable with an Evidence Pack.'
          )
        )}
      </p>
      <button type="button"
              id="vw-empty-speak-btn"
              class="inline-flex items-center gap-2 px-6 py-3.5 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-sm shadow-lg shadow-emerald-500/25 transition active:scale-95">
        <span aria-hidden="true">🎙️</span> ${escapeHTML(t('speakAsCitizenBtn', 'Speak & Seal a First-hand Report'))}
      </button>
      <p class="mt-4 text-[11px] text-zinc-500">
        ${escapeHTML(t('emptySquareFootnote', 'Free · Client-side SHA-256 · Evidence Pack · No ads on testimony'))}
      </p>
    </div>
  `;

  const btn = document.getElementById('vw-empty-speak-btn');
  if (btn && !btn.dataset.wired) {
    btn.dataset.wired = 'true';
    btn.addEventListener('click', () => {
      if (typeof window.switchTab === 'function') window.switchTab('square');
      const ta =
        document.getElementById('mainInput') ||
        document.querySelector('#composer textarea, #post-content, textarea[name="content"]');
      if (ta) {
        ta.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => ta.focus(), 300);
      }
    });
  }
}

if (typeof window !== 'undefined' && !window.__vwEmptySquareLangWired) {
  window.__vwEmptySquareLangWired = true;
  window.addEventListener('languageChanged', () => {
    applyTranslations();
    document.querySelectorAll('[data-vw-empty-square="1"]').forEach((el) => {
      if (el.querySelector('#vw-empty-square')) {
        renderEmptySquare(el);
      }
    });
  });
}
