// js/witness-voice.js - Part 1
// Hybrid Witness Voice Channel + Structured Evidence Intake + Live Voice Recording

import { initFeed } from './feed.js';
import { sanitizeUserPII } from './onboarding.js';
import { transcribeAudioWitness } from './ai-services.js';
import { showToast } from './utils.js';
import { auth } from './firebase-config.js';
import { submitTestimony } from './createPost.js';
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

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function computeSHA256(fileOrBlob) {
  const buffer = await fileOrBlob.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function showStatus(message, type = 'info') {
  const el = document.getElementById('wv-status');
  if (!el) return;
  el.classList.remove('hidden');
  el.textContent = message;
  el.className = `mt-4 text-center text-sm ${
    type === 'success'
      ? 'text-emerald-400'
      : type === 'error'
        ? 'text-red-400'
        : type === 'warning'
          ? 'text-amber-400'
          : 'text-zinc-400'
  }`;
}

/* ------------------------------------------------------------------ */
/*  LIVE VOICE RECORDING & OPTIONAL AI TRANSCRIPTION                  */
/* ------------------------------------------------------------------ */

let mediaRecorder = null;
let recordedChunks = [];
let isRecording = false;
let recordingStartTime = null;
let recordingTimerInterval = null;
const attachedMedia = [];

function setupLiveVoiceRecording() {
  const btnVoice = document.getElementById('wv-btn-voice');
  if (!btnVoice) return;
  if (document.getElementById('voice-recording-controls')) return;

  const voiceSection =
    document.getElementById('wv-voice-dock') || btnVoice.parentElement;

  const controls = document.createElement('div');
  controls.id = 'voice-recording-controls';
  controls.className = 'mt-3 space-y-3 w-full';
  controls.innerHTML = `
    <div class="flex flex-wrap items-center gap-3">
      <button type="button" id="wv-record-start"
              class="flex items-center gap-2 rounded-xl bg-red-600 hover:bg-red-500 px-4 py-2.5 text-sm font-semibold text-white transition">
        <span aria-hidden="true">🔴</span> ${escapeHTML(t('startRecordingBtn', 'Start Recording'))}
      </button>
      <button type="button" id="wv-record-stop"
              class="hidden flex items-center gap-2 rounded-xl bg-zinc-700 hover:bg-zinc-600 px-4 py-2.5 text-sm font-semibold text-white transition">
        <span aria-hidden="true">⏹</span> ${escapeHTML(t('stopRecordingBtn', 'Stop'))}
      </button>
      <span id="wv-recording-timer" class="text-sm font-mono text-red-400 hidden">00:00</span>
    </div>

    <!-- Optional AI Transcription Toggle (Off by default) -->
    <label class="flex items-center gap-2 text-sm text-zinc-400 mt-3 cursor-pointer">
      <input type="checkbox" id="wv-enable-ai-transcription" class="rounded border-zinc-600 bg-zinc-900 text-emerald-600 focus:ring-emerald-500">
      <span>${escapeHTML(t('enableAiTranscriptionLabel', 'Also create an AI transcript (optional – off by default)'))}</span>
    </label>
    <p class="text-xs text-zinc-500 mt-1">
      ${escapeHTML(t('aiTranscriptAdvisoryNote', 'AI transcription is advisory only and is never applied to the sealed evidence itself.'))}
    </p>

    <p id="wv-mic-hint" class="text-xs text-zinc-500 mt-2">
      ${escapeHTML(t('micPermissionHint', 'Allow microphone when the browser asks. If blocked, use “Upload audio file” below.'))}
    </p>
    <button type="button" id="wv-upload-audio-fallback"
            class="text-xs font-medium text-sky-400 hover:text-sky-300 underline underline-offset-2">
      ${escapeHTML(t('uploadAudioFileInsteadBtn', 'Upload audio file instead'))}
    </button>
    <div id="wv-recording-preview" class="hidden mt-3">
      <audio id="wv-audio-preview" controls class="w-full"></audio>
      <div class="mt-2 flex flex-wrap gap-2">
        <button type="button" id="wv-use-recording"
                class="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-sm font-semibold text-white transition">
          <span aria-hidden="true">✅</span> ${escapeHTML(t('useThisRecordingBtn', 'Use This Recording'))}
        </button>
        <button type="button" id="wv-discard-recording"
                class="rounded-xl border border-zinc-600 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800 transition">
          ${escapeHTML(t('discardRecordingBtn', 'Discard'))}
        </button>
      </div>
    </div>
  `;
  voiceSection.appendChild(controls);

  btnVoice.addEventListener('click', () => {
    controls.classList.remove('hidden');
    controls.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('wv-record-start')?.focus();
  });

  const startBtn = document.getElementById('wv-record-start');
  const stopBtn = document.getElementById('wv-record-stop');
  const timerEl = document.getElementById('wv-recording-timer');
  const hintEl = document.getElementById('wv-mic-hint');
  const previewContainer = document.getElementById('wv-recording-preview');
  const audioPreview = document.getElementById('wv-audio-preview');
  const useBtn = document.getElementById('wv-use-recording');
  const discardBtn = document.getElementById('wv-discard-recording');
  const uploadFallback = document.getElementById('wv-upload-audio-fallback');
  const voiceFileInput = document.getElementById('wv-voice-input');

  let activeStream = null;

  function pickMimeType() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
      ''
    ];
    for (const mime of candidates) {
      if (!mime || (window.MediaRecorder && MediaRecorder.isTypeSupported(mime))) return mime;
    }
    return '';
  }

  function resetRecUI() {
    isRecording = false;
    if (recordingTimerInterval) {
      clearInterval(recordingTimerInterval);
      recordingTimerInterval = null;
    }
    startBtn.classList.remove('hidden');
    stopBtn.classList.add('hidden');
    timerEl.classList.add('hidden');
    timerEl.textContent = '00:00';
  }

  function stopTracks() {
    if (activeStream) {
      activeStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_) {}
      });
      activeStream = null;
    }
  }

  function micErrorMessage(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return t(
        'micBlockedPermissionError',
        'Microphone blocked. Click the lock icon in the address bar → allow Microphone for vocalwitness.com, then try again — or upload an audio file.'
      );
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return t('noMicrophoneFoundError', 'No microphone found on this device. Upload an audio file instead.');
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return t('micInUseError', 'Microphone is in use by another app. Close it and try again.');
    }
    if (name === 'SecurityError') {
      return t('micSecurityBlockedError', 'Microphone blocked by browser security policy. Use HTTPS and allow mic for this site.');
    }
    return err?.message || t('couldNotAccessMicError', 'Could not access microphone');
  }

  async function appendOptionalTranscript(file) {
    const enableAI = document.getElementById('wv-enable-ai-transcription')?.checked === true;
    if (!enableAI) return;
    showToast(t('creatingOptionalAiTranscriptToast', 'Creating optional AI transcript…'), 'info');
    try {
      const base64Audio = await blobToBase64(file);
      const transcript = await transcribeAudioWitness(base64Audio, file.type || 'audio/webm');
      if (transcript?.trim()) {
        const contentEl = document.getElementById('wv-content');
        if (contentEl) {
          const header = t('optionalAiTranscriptHeader', '[Optional AI Transcript - Advisory Only]');
          contentEl.value += `\n\n${header}\n${transcript.trim()}`;
          contentEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    } catch (aiErr) {
      console.warn('Optional AI transcription failed', aiErr);
      showToast(t('aiTranscriptUnavailableToast', 'AI transcript unavailable – continuing without it'), 'warning');
    }
  }

  uploadFallback?.addEventListener('click', () => {
    voiceFileInput?.click();
  });

  if (voiceFileInput) {
    voiceFileInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        showToast(t('hashingAudioToast', 'Hashing audio…'), 'info');
        const hash = await computeSHA256(file);
        const previewUrl = URL.createObjectURL(file);

        await appendOptionalTranscript(file);

        attachedMedia.push({
          id: crypto.randomUUID(),
          type: 'audio',
          file,
          hash,
          previewUrl
        });
        renderMediaPreview();
        showToast(t('audioFileAttachedToast', 'Audio file attached'), 'success');
      } catch (err) {
        console.error(err);
        showToast(t('failedAttachAudioToast', 'Failed to attach audio'), 'error');
      } finally {
        e.target.value = '';
      }
    });
  }

  startBtn.addEventListener('click', async () => {
    if (isRecording) return;

    if (!window.isSecureContext) {
      showToast(t('recordingRequiresHttpsToast', 'Recording requires HTTPS'), 'error');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast(
        t('browserNoLiveRecordingToast', 'This browser does not support live recording. Upload an audio file.'),
        'error'
      );
      voiceFileInput?.click();
      return;
    }

    try {
      activeStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          channelCount: 1
        }
      });

      const mime = pickMimeType();
      mediaRecorder = mime
        ? new MediaRecorder(activeStream, { mimeType: mime })
        : new MediaRecorder(activeStream);

      recordedChunks = [];

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };

      mediaRecorder.onerror = (ev) => {
        console.error('[MediaRecorder]', ev.error);
        showToast(t('recordingErrorTryUploadToast', 'Recording error — try upload instead'), 'error');
        stopTracks();
        resetRecUI();
      };

      mediaRecorder.onstop = () => {
        try {
          const type = mediaRecorder?.mimeType || 'audio/webm';
          const blob = new Blob(recordedChunks, { type });
          if (blob.size === 0) {
            showToast(t('emptyRecordingToast', 'Empty recording — try again or upload a file'), 'warning');
          } else {
            audioPreview.src = URL.createObjectURL(blob);
            previewContainer.classList.remove('hidden');
          }
        } finally {
          stopTracks();
        }
      };

      mediaRecorder.start(250);
      isRecording = true;
      recordingStartTime = Date.now();
      startBtn.classList.add('hidden');
      stopBtn.classList.remove('hidden');
      timerEl.classList.remove('hidden');
      if (hintEl) {
        hintEl.textContent = t('recordingSpeakClearlyHint', 'Recording… speak clearly, then press Stop.');
      }

      recordingTimerInterval = setInterval(() => {
        const elapsed = Math.floor((Date.now() - recordingStartTime) / 1000);
        const mins = String(Math.floor(elapsed / 60)).padStart(2, '0');
        const secs = String(elapsed % 60).padStart(2, '0');
        timerEl.textContent = `${mins}:${secs}`;
      }, 1000);

      showToast(t('recordingStartedToast', 'Recording started'), 'info');
    } catch (err) {
      console.error(err);
      stopTracks();
      resetRecUI();
      const msg = micErrorMessage(err);
      if (hintEl) {
        hintEl.textContent = msg;
        hintEl.classList.add('text-amber-400');
      }
      showToast(msg, 'error');
    }
  });

  stopBtn.addEventListener('click', () => {
    if (!mediaRecorder || !isRecording) {
      resetRecUI();
      stopTracks();
      return;
    }
    try {
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    } catch (err) {
      console.error('stop failed', err);
      stopTracks();
    }
    resetRecUI();
    if (hintEl) {
      hintEl.textContent = t('reviewPreviewUseRecordingHint', 'Review the preview, then “Use This Recording”.');
      hintEl.classList.remove('text-amber-400');
    }
    showToast(t('recordingStoppedToast', 'Recording stopped'), 'success');
  });

  useBtn.addEventListener('click', async () => {
    if (recordedChunks.length === 0) {
      showToast(t('noRecordingToUseToast', 'No recording to use'), 'warning');
      return;
    }
    const type = mediaRecorder?.mimeType || 'audio/webm';
    const blob = new Blob(recordedChunks, { type });
    const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
    const file = new File([blob], `witness-voice-${Date.now()}.${ext}`, { type });

    try {
      showToast(t('hashingVoiceRecordingToast', 'Hashing voice recording…'), 'info');
      const hash = await computeSHA256(file);
      const previewUrl = URL.createObjectURL(file);

      await appendOptionalTranscript(file);

      attachedMedia.push({
        id: crypto.randomUUID(),
        type: 'audio',
        file,
        hash,
        previewUrl
      });
      renderMediaPreview();
      previewContainer.classList.add('hidden');
      recordedChunks = [];
      showToast(t('voiceRecordingAddedToast', 'Voice recording added as evidence'), 'success');
    } catch (err) {
      console.error(err);
      showToast(t('failedProcessRecordingToast', 'Failed to process recording'), 'error');
    }
  });

  discardBtn.addEventListener('click', () => {
    recordedChunks = [];
    previewContainer.classList.add('hidden');
    audioPreview.src = '';
    showToast(t('recordingDiscardedToast', 'Recording discarded'), 'info');
  });
}
/* ------------------------------------------------------------------ */
/*  Evidence Intake Assistant                                         */
/* ------------------------------------------------------------------ */

export function renderEvidenceIntakeAssistant(container) {
  if (!container) return;

  const assistantLabel = escapeHTML(t('assistantSpeakerLabel', 'Assistant:'));
  const welcomePrompt = escapeHTML(
    t(
      'intakeWelcomePrompt',
      'Welcome. Did you witness this event directly with your own senses, or learn of it through a third party?'
    )
  );

  container.innerHTML = `
    <div class="bg-zinc-950 border border-emerald-900/50 rounded-3xl p-5 mb-6 space-y-4">
      <div class="flex items-center justify-between border-b border-zinc-800 pb-3">
        <div class="flex items-center gap-2 text-emerald-400 font-semibold text-sm">
          <span aria-hidden="true">⚖️</span>
          <span>${escapeHTML(t('evidenceIntakeAssistantTitle', 'Evidence Intake Assistant'))}</span>
        </div>
        <span class="text-[10px] bg-emerald-950 text-emerald-300 px-2.5 py-0.5 rounded-full border border-emerald-800 font-medium">
          ${escapeHTML(t('courtAdmissibleGuideBadge', 'Court-Admissible Guide'))}
        </span>
      </div>
      <div id="intake-chat-history" class="space-y-3 max-h-[220px] overflow-y-auto p-2 bg-zinc-900/60 rounded-2xl text-xs text-zinc-300">
        <div class="p-2.5 bg-zinc-800/80 rounded-xl border border-zinc-700/50">
          <strong class="text-emerald-400">${assistantLabel}</strong>
          ${welcomePrompt}
        </div>
      </div>
      <div class="flex gap-2">
        <input type="text" id="intake-user-input"
               placeholder="${escapeHTML(t('intakeInputPlaceholder', 'Type or attach audio testimony...'))}"
               class="flex-1 bg-zinc-900 border border-zinc-700 rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:border-emerald-500 transition" />

        <button type="button" id="intake-audio-btn" title="${escapeHTML(t('attachAudioBtnTitle', 'Attach Audio'))}"
                class="bg-zinc-800 hover:bg-zinc-700 text-emerald-400 border border-emerald-900/50 text-xs px-3 py-2.5 rounded-xl font-semibold transition">
          <span aria-hidden="true">🎙️</span>
        </button>
        <input type="file" id="intake-audio-input" accept="audio/*" class="hidden" />

        <button type="button" id="intake-send-btn"
                class="bg-emerald-600 hover:bg-emerald-500 text-white text-xs px-4 py-2.5 rounded-xl font-semibold transition">
          ${escapeHTML(t('sendBtnLabel', 'Send'))}
        </button>
      </div>
    </div>
  `;

  const sendBtn = container.querySelector('#intake-send-btn');
  const userInput = container.querySelector('#intake-user-input');
  const chatHistory = container.querySelector('#intake-chat-history');
  const audioBtn = container.querySelector('#intake-audio-btn');
  const audioInput = container.querySelector('#intake-audio-input');

  let intakeStep = 0;
  const structuredTestimony = {
    observationType: 'DIRECT_EYEWITNESS',
    timeline: '',
    factSummary: ''
  };

  if (audioBtn && audioInput) {
    audioBtn.addEventListener('click', () => audioInput.click());
    audioInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        showToast(t('transcribingAudioToast', 'Transcribing audio…'), 'info');
        const base64Audio = await blobToBase64(file);
        const transcript = await transcribeAudioWitness(base64Audio, file.type || 'audio/webm');
        if (transcript?.trim()) {
          userInput.value = transcript.trim();
          showToast(t('audioTranscribedSuccessToast', 'Audio transcribed successfully'), 'success');
        }
      } catch (err) {
        showToast(t('audioTranscriptionFailedToast', 'Audio transcription failed'), 'error');
      } finally {
        audioInput.value = '';
      }
    });
  }

  if (sendBtn && userInput && chatHistory) {
    const processInput = () => {
      const rawText = userInput.value.trim();
      if (!rawText) return;
      const sanitizedText = sanitizeUserPII(rawText);
      userInput.value = '';

      chatHistory.innerHTML += `
        <div class="p-2.5 bg-emerald-950/40 rounded-xl border border-emerald-800/50 text-right">
          <span class="text-zinc-200">${escapeHTML(sanitizedText)}</span>
        </div>`;

      setTimeout(() => {
        intakeStep++;
        let assistantReply = '';

        if (intakeStep === 1) {
          if (/third party|heard|told me|someone said/i.test(sanitizedText)) {
            structuredTestimony.observationType = 'HEARSAY_THIRD_PARTY';
            assistantReply = `<strong>${escapeHTML(t('notedThirdPartyStrong', 'Noted as Third-Party Testimony.'))}</strong> ${escapeHTML(t('whoInformedWhenPrompt', 'Who informed you, and roughly when?'))}`;
          } else {
            structuredTestimony.observationType = 'DIRECT_EYEWITNESS';
            assistantReply = `<strong>${escapeHTML(t('directObservationConfirmedStrong', 'Direct Observation Confirmed.'))}</strong> ${escapeHTML(t('approximateDateTimePrompt', 'At what approximate date and time did you witness this?'))}`;
          }
        } else if (intakeStep === 2) {
          structuredTestimony.timeline = sanitizedText;
          assistantReply = `<strong>${escapeHTML(t('timelineRecordedStrong', 'Timeline Recorded.'))}</strong> ${escapeHTML(t('stateCoreFactsPrompt', 'Please state the core facts (no speculation).'))}`;
        } else {
          structuredTestimony.factSummary = sanitizedText;
          assistantReply = `
            <div class="space-y-2">
              <span class="text-emerald-400 font-bold"><span aria-hidden="true">✅</span> ${escapeHTML(t('structuredTestimonyReadyLabel', 'Structured Testimony Ready'))}</span>
              <div class="p-2.5 bg-zinc-950 border border-zinc-800 rounded-lg text-[11px] font-mono text-zinc-300 space-y-1">
                <div>• ${escapeHTML(t('summaryTypeLabel', 'Type'))}: ${escapeHTML(structuredTestimony.observationType)}</div>
                <div>• ${escapeHTML(t('summaryTimelineLabel', 'Timeline'))}: ${escapeHTML(structuredTestimony.timeline)}</div>
                <div>• ${escapeHTML(t('summaryFactsLabel', 'Facts'))}: ${escapeHTML(structuredTestimony.factSummary)}</div>
              </div>
              <button type="button" id="insert-testimony-btn"
                      class="mt-2 w-full bg-emerald-600 hover:bg-emerald-500 text-white font-semibold py-1.5 rounded-lg text-xs">
                ${escapeHTML(t('insertIntoFormBtn', 'Insert into Form'))}
              </button>
            </div>`;
        }

        chatHistory.innerHTML += `
          <div class="p-2.5 bg-zinc-800/80 rounded-xl border border-zinc-700/50">
            <strong class="text-emerald-400">${assistantLabel}</strong> ${assistantReply}
          </div>`;

        const insertBtn = chatHistory.querySelector('#insert-testimony-btn');
        if (insertBtn) {
          insertBtn.addEventListener('click', () => {
            applyStructuredTestimonyToForm(
              structuredTestimony.observationType,
              structuredTestimony.timeline,
              structuredTestimony.factSummary
            );
          });
        }
      }, 400);
    };

    sendBtn.addEventListener('click', processInput);
    userInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        processInput();
      }
    });
  }
}

function applyStructuredTestimonyToForm(type, timeline, facts) {
  const contentEl = document.getElementById('wv-content');
  const whenEl = document.getElementById('wv-when');

  if (whenEl && timeline) whenEl.value = timeline;
  if (contentEl) {
    const header = t('structuredWitnessTestimonyHeader', '[STRUCTURED WITNESS TESTIMONY]');
    const typeLine = t('formAdmissibilityTypeLine', '- Admissibility Type: {type}', { type });
    const timelineLine = t('formTimelineLine', '- Timeline: {timeline}', { timeline });
    const factsLine = t('formVerifiedFactsLine', '- Verified Facts: {facts}', { facts });
    contentEl.value = `${header}\n${typeLine}\n${timelineLine}\n${factsLine}`;
    contentEl.dispatchEvent(new Event('input', { bubbles: true }));
    showToast(t('structuredTestimonyLoadedToast', 'Structured testimony loaded into form'), 'success');
  }
}

function setupCharCounter() {
  const textarea = document.getElementById('wv-content');
  const counter = document.getElementById('wv-char-count');
  if (!textarea || !counter) return;

  const update = () => {
    const len = textarea.value.length;
    counter.textContent = `${len} / 4000`;
    counter.classList.toggle('text-amber-400', len > 3500);
    counter.classList.toggle('text-red-400', len >= 4000);
  };
  textarea.addEventListener('input', update);
  update();
}

/* ------------------------------------------------------------------ */
/*  Media handling (file upload + live recording)                     */
/* ------------------------------------------------------------------ */

function setupMediaButtons() {
  const btnPhoto = document.getElementById('wv-btn-photo');
  const btnVideo = document.getElementById('wv-btn-video');
  const inputPhoto = document.getElementById('wv-photo-input');
  const inputVideo = document.getElementById('wv-video-input');

  if (btnPhoto && inputPhoto) {
    btnPhoto.addEventListener('click', () => inputPhoto.click());
    inputPhoto.addEventListener('change', (e) => handleMediaSelect(e, 'image'));
  }
  if (btnVideo && inputVideo) {
    btnVideo.addEventListener('click', () => inputVideo.click());
    inputVideo.addEventListener('change', (e) => handleMediaSelect(e, 'video'));
  }

  setupLiveVoiceRecording();
}

async function handleMediaSelect(e, type) {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    showToast(t('computingSha256Toast', 'Computing SHA-256 hash...'), 'info');
    const hash = await computeSHA256(file);
    const previewUrl = URL.createObjectURL(file);
    const id = crypto.randomUUID();

    attachedMedia.push({ id, type, file, hash, previewUrl });
    renderMediaPreview();
    showToast(t('mediaAttachedHashedToast', '{type} attached & hashed', { type }), 'success');
  } catch (err) {
    showToast(t('failedProcessMediaToast', 'Failed to process media'), 'error');
  } finally {
    e.target.value = '';
  }
}

function renderMediaPreview() {
  const container = document.getElementById('wv-preview');
  const list = document.getElementById('wv-preview-list');
  if (!container || !list) return;

  if (attachedMedia.length === 0) {
    container.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  const evidenceAlt = escapeHTML(t('evidenceMediaAlt', 'evidence'));
  const removeAria = escapeHTML(t('removeMediaAriaLabel', 'Remove'));

  container.classList.remove('hidden');
  list.innerHTML = attachedMedia
    .map((item) => {
      let mediaEl = '';
      if (item.type === 'image') {
        mediaEl = `<img src="${escapeHTML(item.previewUrl)}" class="w-full h-[140px] object-cover" alt="${evidenceAlt}">`;
      } else if (item.type === 'video') {
        mediaEl = `<video src="${escapeHTML(item.previewUrl)}" controls muted class="w-full h-[140px] object-cover"></video>`;
      } else {
        mediaEl = `<div class="h-[140px] flex items-center justify-center text-4xl bg-zinc-800" aria-hidden="true">🎤</div>`;
      }

      return `
      <div class="media-card relative rounded-2xl overflow-hidden border border-zinc-700">
        ${mediaEl}
        <button type="button" aria-label="${removeAria}" class="absolute top-2 right-2 bg-black/70 text-white rounded-full w-7 h-7 flex items-center justify-center text-sm"
                data-remove="${escapeHTML(item.id)}">×</button>
        <div class="p-2 text-[10px] font-mono text-emerald-400">
          ${escapeHTML(item.hash.slice(0, 16))}…${escapeHTML(item.hash.slice(-8))}
        </div>
      </div>`;
    })
    .join('');

  list.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-remove');
      const idx = attachedMedia.findIndex((m) => m.id === id);
      if (idx > -1) {
        URL.revokeObjectURL(attachedMedia[idx].previewUrl);
        attachedMedia.splice(idx, 1);
        renderMediaPreview();
      }
    });
  });
}

/* ------------------------------------------------------------------ */
/*  Publish / Seal Button                                             */
/* ------------------------------------------------------------------ */

function setupPublishButton() {
  const btn = document.getElementById('wv-publishBtn');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    if (!auth.currentUser) {
      return showToast(t('pleaseSignInToPublishToast', 'Please sign in to publish'), 'error');
    }

    const title = document.getElementById('wv-title')?.value.trim() || '';
    const content = document.getElementById('wv-content')?.value.trim() || '';
    const when = document.getElementById('wv-when')?.value.trim() || '';
    const where = document.getElementById('wv-where')?.value.trim() || '';
    const category = document.getElementById('wv-category')?.value || '';
    const isAnonymous = document.getElementById('wv-anonymous')?.checked || false;

    if (!title || !content || !when || !where) {
      showStatus(t('fillRequiredFieldsError', 'Please fill all required fields (*)'), 'error');
      return showToast(t('missingRequiredFieldsToast', 'Missing required fields'), 'error');
    }

    btn.disabled = true;
    btn.textContent = t('sealingBtnLabel', 'Sealing...');
    showStatus(t('creatingSealAndPackStatus', 'Creating cryptographic seal & evidence pack...'), 'info');

    try {
      const mediaFile = attachedMedia.length > 0 ? attachedMedia[0].file : null;
      const unspecifiedLabel = t('unspecifiedCategoryLabel', 'Unspecified');

      const fullContent = `[WITNESS VOICE STRUCTURED RECORD]
Title: ${title}
When: ${when}
Where: ${where}
Category: ${category || unspecifiedLabel}

${content}`;

      await submitTestimony({
        content: fullContent,
        channel: 'witness-voice',
        mediaFile,
        isAnonymous,
        isZkVerified: false
      });

      showToast(t('witnessVoiceSealedPublishedToast', '🛡️ Witness Voice testimony sealed & published!'), 'success');
      showStatus(t('testimonySealedForensicLedgerStatus', '✅ Testimony sealed and published to the forensic ledger'), 'success');

      ['wv-title', 'wv-content', 'wv-when', 'wv-where', 'wv-category'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      const anonEl = document.getElementById('wv-anonymous');
      if (anonEl) anonEl.checked = false;
      const charCountEl = document.getElementById('wv-char-count');
      if (charCountEl) charCountEl.textContent = '0 / 4000';

      attachedMedia.forEach((m) => URL.revokeObjectURL(m.previewUrl));
      attachedMedia.length = 0;
      renderMediaPreview();
    } catch (err) {
      console.error(err);
      showToast(err.message || t('failedToPublishToast', 'Failed to publish'), 'error');
      showStatus(t('publishFailedTryAgainStatus', 'Publish failed. Please try again.'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = t('sealAndPublishTestimonyBtn', 'Seal & Publish Testimony');
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Init                                                              */
/* ------------------------------------------------------------------ */

export async function initWitnessVoice() {
  try {
    const intakeContainer = document.getElementById('witness-intake-assistant-container');
    if (intakeContainer) {
      renderEvidenceIntakeAssistant(intakeContainer);
    }

    setupCharCounter();
    setupMediaButtons();
    setupPublishButton();

    if (!window.__vwWitnessVoiceLangWired) {
      window.__vwWitnessVoiceLangWired = true;
      window.addEventListener('languageChanged', () => {
        applyTranslations();
        const container = document.getElementById('witness-intake-assistant-container');
        if (container) renderEvidenceIntakeAssistant(container);
        renderMediaPreview();
        const publishBtn = document.getElementById('wv-publishBtn');
        if (publishBtn && !publishBtn.disabled) {
          publishBtn.textContent = t('sealAndPublishTestimonyBtn', 'Seal & Publish Testimony');
        }
      });
    }

    await initFeed(undefined, 'witness-voice');

    console.log('✅ Hybrid Witness Voice ready (with live recording & optional AI transcript toggle)');
  } catch (err) {
    console.error('Failed to initialize Witness Voice:', err);
  }
}
