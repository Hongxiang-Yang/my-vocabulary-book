import { RATING } from './srs.js';

// A single quiet pitch glide per grade. Leave room for the next word.
const GLIDES = {
  [RATING.AGAIN]: [392, 220],
  [RATING.HARD]: [440, 440],
  [RATING.GOOD]: [523, 784],
};
const TONE_MS = 130;

export function createReviewSound({ enabled, getAudioUrl }, browser = window) {
  let context, tone, audio, utterance;
  let cardId, retry, timer;
  let revision = 0;
  let quietUntil = 0;

  function stopWord() {
    revision++;
    retry = null;
    clearTimeout(timer);
    audio?.pause();
    if (utterance) {
      utterance.onerror = null;
      browser.speechSynthesis.cancel();
      utterance = null;
    }
  }

  function synthesize(word, request) {
    if (!browser.speechSynthesis || !browser.SpeechSynthesisUtterance) return;
    const speech = new browser.SpeechSynthesisUtterance(word);
    speech.lang = 'en-US';
    speech.rate = 0.94;
    speech.onerror = event => {
      if (request === revision && event.error === 'not-allowed') {
        retry = () => synthesize(word, request);
      }
    };
    utterance = speech;
    browser.speechSynthesis.speak(speech);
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
        await audio.play();
        return;
      } catch (error) {
        if (request !== revision) return;
        if (error.name === 'NotAllowedError') {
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
      const result = getAudioUrl(word);
      // Cached audio can start synchronously inside a trusted click.
      url = typeof result === 'string' ? result : await result;
    } catch { /* Use local speech when lookup fails. */ }
    if (request !== revision) return;
    const delay = quietUntil - Date.now();
    if (delay > 0) timer = setTimeout(() => play(word, url, request), delay);
    else await play(word, url, request);
  }

  function unlock() {
    if (!enabled) return;
    try {
      const Context = browser.AudioContext || browser.webkitAudioContext;
      if (Context) context ??= new Context();
      if (context && context.state !== 'running') context.resume().catch(() => {});
    } catch { /* Grading also works without Web Audio. */ }
    const pending = retry;
    retry = null;
    pending?.();
  }

  function grade(rating) {
    stopWord();
    if (!enabled || !GLIDES[rating] || browser.document?.hidden) return;
    unlock();
    if (!context || context.state !== 'running') return;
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
      gain.gain.linearRampToValueAtTime(0.09, start + 0.009);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(gain).connect(context.destination);
      oscillator.onended = () => { if (tone === oscillator) tone = null; };
      oscillator.start(start);
      oscillator.stop(end);
      tone = oscillator;
      quietUntil = Date.now() + TONE_MS;
    } catch { /* Audio device errors must not block the next card. */ }
  }

  function leave() {
    cardId = null;
    stopWord();
  }

  return {
    unlock, speak, grade, leave,
    show(record) {
      if (cardId === record.id) return;
      cardId = record.id;
      return speak(record.word);
    },
    setEnabled(value) {
      enabled = value;
      if (!enabled) {
        stopWord();
        tone?.stop();
        quietUntil = 0;
      } else {
        unlock();
      }
    },
  };
}
