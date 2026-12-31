import { RATING } from './srs.js';

// A single quiet pitch glide per grade. Leave room for the next word.
const GLIDES = {
  [RATING.AGAIN]: [392, 220],
  [RATING.HARD]: [440, 440],
  [RATING.GOOD]: [523, 784],
};
const TONE_MS = 130;

// Generate the same short glides as PCM for iOS media playback. This route
// does not depend on the ambient Web Audio channel or any downloaded files.
const mediaClips = new Map();
function clip(rating) {
  if (mediaClips.has(rating)) return mediaClips.get(rating);
  const rate = 16000;
  const frames = rate * (rating ? TONE_MS : 40) / 1000;
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at, name) => bytes.set(new TextEncoder().encode(name), at);
  tag(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // Mono, 16-bit PCM
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, frames * 2, true);
  if (rating) {
    const [from, to] = GLIDES[rating];
    let phase = 0;
    for (let i = 0; i < frames; i++) {
      const progress = i / frames;
      phase += 2 * Math.PI * from * (to / from) ** progress / rate;
      const envelope = Math.min(1, i / (rate * 0.008)) * (1 - progress) ** 2;
      view.setInt16(44 + 2 * i, 9000 * envelope * Math.sin(phase), true);
    }
  }
  const url = 'data:audio/wav;base64,' + btoa(String.fromCharCode(...bytes));
  mediaClips.set(rating, url);
  return url;
}

export function createReviewSound({ enabled, getAudioUrl }, browser = window) {
  const nav = browser.navigator;
  const ios = /iPhone|iPad|iPod/.test(nav?.userAgent || '')
    || (nav?.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  let context, tone, audio, utterance, cue, resuming;
  let primed = false;
  let gradeId = 0;
  let cardId, cardFlipped, retry, timer;
  let revision = 0;
  let quietUntil = 0;

  // Fetch the actual recordings, not just dictionary URLs. Keep a bounded
  // window in memory so playback still uses the gesture-unlocked iOS player.
  const clips = new Map();
  let loading = 0;
  let voicesWarmed = false;
  let englishVoice;
  function findLocalVoice() {
    try {
      const available = browser.speechSynthesis?.getVoices?.() || [];
      const english = available.filter(v => v.localService && /^en[-_]/i.test(v.lang));
      englishVoice = english.find(v => /^en[-_]US$/i.test(v.lang)) || english[0];
    } catch { /* Default voice remains usable. */ }
  }

  async function loadClip(word, entry) {
    loading++;
    const controller = new AbortController();
    entry.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const url = await getAudioUrl(word, controller.signal);
      if (!url || controller.signal.aborted) return;
      entry.remote = url;
      const response = await browser.fetch(url, { signal: controller.signal, credentials: 'omit' });
      if (!response.ok) return;
      const data = await response.blob();
      if (!controller.signal.aborted && data.size && data.size <= 1024 * 1024 && !data.type?.startsWith('text/')) {
        entry.url = browser.URL.createObjectURL(data);
      }
    } catch {
      // Pending, unavailable and CORS-blocked clips use warmed local speech.
    } finally {
      clearTimeout(timeout);
      loading--;
      fillQueue();
    }
  }

  function fillQueue() {
    for (const [word, entry] of clips) {
      if (loading >= 3) break;
      if (!entry.controller) void loadClip(word, entry);
    }
  }

  function preload(words) {
    const wanted = new Set(enabled ? words.slice(0, 40) : []);
    for (const [word, entry] of clips) {
      if (wanted.has(word)) continue;
      entry.controller?.abort();
      if (entry.url) browser.URL.revokeObjectURL(entry.url);
      clips.delete(word);
    }
    if (!wanted.size) return;
    if (!voicesWarmed) {
      findLocalVoice();
      browser.speechSynthesis?.addEventListener?.('voiceschanged', findLocalVoice);
      voicesWarmed = true;
    }
    for (const word of wanted) {
      if (!clips.has(word)) clips.set(word, {});
    }
    fillQueue();
  }

  function stopWord() {
    revision++;
    retry = null;
    clearTimeout(timer);
    if (audio && audio.src !== mediaClips.get(0)) audio.pause();
    if (utterance) {
      utterance.onerror = null;
      browser.speechSynthesis.cancel();
      utterance = null;
    }
  }

  function synthesize(word, request) {
    if (!browser.speechSynthesis || !browser.SpeechSynthesisUtterance) return;
    const speech = new browser.SpeechSynthesisUtterance(word);
    speech.lang = englishVoice?.lang || 'en-US';
    if (englishVoice) speech.voice = englishVoice;
    speech.rate = 0.94;
    speech.onerror = event => {
      if (request === revision && event.error === 'not-allowed') {
        retry = () => synthesize(word, request);
      }
    };
    utterance = speech;
    try {
      browser.speechSynthesis.resume?.();
      browser.speechSynthesis.speak(speech);
    } catch { retry = () => synthesize(word, request); }
  }

  async function play(word, url, request) {
    if (request !== revision) return;
    if (browser.document?.hidden) {
      retry = () => play(word, url, request);
      return;
    }
    if (url) {
      try {
        // Reuse the media element unlocked by the user's gesture on mobile.
        audio ??= new browser.Audio();
        audio.src = url;
        // A stalled media response may never reject play(). Keep the next
        // card independent, and retire the old promise before speaking.
        const deadline = setTimeout(() => {
          if (request !== revision) return;
          audio.pause();
          synthesize(word, ++revision);
        }, 2500);
        try { await audio.play(); } finally { clearTimeout(deadline); }
        return;
      } catch (error) {
        if (request !== revision) return;
        if (error.name === 'NotAllowedError' && (!ios || !browser.speechSynthesis)) {
          retry = () => play(word, url, request);
          return;
        }
      }
    }
    synthesize(word, request);
  }

  async function speak(word) {
    if (!enabled || !word) return;
    stopWord();
    const request = revision;
    let url;
    try {
      const cached = clips.get(word);
      // Never wait for a pending download on card entry. If speech is
      // unavailable, ordinary media playback remains the last resort.
      const result = cached && (cached.url || browser.speechSynthesis)
        ? cached.url || '' : cached?.remote || getAudioUrl(word);
      // Cached audio can start synchronously inside a trusted click.
      url = typeof result === 'string' ? result : await result;
    } catch { /* Use local speech when lookup fails. */ }
    if (request !== revision) return;
    const delay = quietUntil - Date.now();
    if (delay > 0) timer = setTimeout(() => play(word, url, request), delay);
    else await play(word, url, request);
  }

  function primeMobileAudio() {
    if (primed) return;
    primed = true;
    if (!ios) {
      if (voicesWarmed && !utterance) primeSpeech();
      return;
    }
    try {
      if (nav.audioSession) nav.audioSession.type = 'playback';
    } catch { /* Older Safari versions have no writable audio session. */ }
    try {
      audio ??= new browser.Audio();
      cue ??= new browser.Audio();
      for (const player of [audio, cue]) {
        player.preload = 'auto';
        player.playsInline = true;
        player.src = clip(0);
        player.play()?.catch(() => {
          if (player.src === clip(0)) primed = false;
        });
      }
    } catch { /* Keep speech and oscillator fallback available. */ }
    primeSpeech();
  }

  function primeSpeech() {
    try {
      if (browser.speechSynthesis && browser.SpeechSynthesisUtterance) {
        const silent = new browser.SpeechSynthesisUtterance(' ');
        silent.lang = englishVoice?.lang || 'en-US';
        if (englishVoice) silent.voice = englishVoice;
        silent.volume = 0;
        browser.speechSynthesis.resume?.();
        browser.speechSynthesis.speak(silent);
      }
    } catch { /* Speech is optional. */ }
  }

  function unlock() {
    if (!enabled || browser.document?.hidden) return;
    primeMobileAudio();
    try {
      const Context = browser.AudioContext || browser.webkitAudioContext;
      if (Context && (!context || context.state === 'closed')) context = new Context();
      if (context && context.state !== 'running') {
        resuming = context.resume().catch(() => {});
      }
    } catch { /* Grading also works without Web Audio. */ }
    const pending = retry;
    retry = null;
    pending?.();
  }

  function grade(rating) {
    stopWord();
    if (!enabled || !GLIDES[rating] || browser.document?.hidden) return;
    unlock();
    const id = ++gradeId;
    quietUntil = Date.now() + TONE_MS;
    const fallback = () => {
      if (!enabled || id !== gradeId || browser.document?.hidden || Date.now() >= quietUntil) return;
      if (context?.state === 'running') playOscillator(rating);
    };
    if (ios && cue) {
      try {
        cue.src = clip(rating);
        cue.play()?.catch(() => resuming ? resuming.then(fallback) : fallback());
        return;
      } catch { /* Use Web Audio below. */ }
    }
    if (context?.state === 'running') fallback();
    else resuming?.then(fallback);
  }

  function playOscillator(rating) {
    try {
      tone?.stop();
      const [from, to] = GLIDES[rating];
      const start = context.currentTime;
      const end = start + TONE_MS / 1000;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(from, start);
      oscillator.frequency.exponentialRampToValueAtTime(to, end);
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.16, start + 0.009);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(gain).connect(context.destination);
      oscillator.onended = () => { if (tone === oscillator) tone = null; };
      oscillator.start(start);
      oscillator.stop(end);
      tone = oscillator;
    } catch { /* Audio device errors must not block the next card. */ }
  }

  function suspend() {
    primed = false;
    gradeId++;
    cue?.pause();
    tone?.stop();
    quietUntil = 0;
    stopWord();
    try {
      if (ios && nav.audioSession?.type === 'playback') nav.audioSession.type = 'auto';
    } catch { /* Optional API. */ }
  }

  function leave() {
    cardId = null;
    stopWord();
  }

  return {
    unlock, speak, grade, leave, suspend, preload,
    show(record, flipped = false) {
      if (cardId === record.id && cardFlipped === flipped) return;
      cardFlipped = flipped;
      cardId = record.id;
      return speak(record.word);
    },
    setEnabled(value) {
      enabled = value;
      if (!enabled) {
        suspend();
        preload([]);
      } else {
        unlock();
      }
    },
  };
}
