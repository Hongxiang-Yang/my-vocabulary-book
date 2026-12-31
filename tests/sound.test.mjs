import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchDictionaryContext } from '../src/context.js';
import { createReviewSound } from '../src/sound.js';
import { RATING } from '../src/srs.js';

const first = { id: 1, word: 'one' };
const second = { id: 2, word: 'two' };

function setup(getAudioUrl = word => word, enabled = true) {
  const played = [], spoken = [], tones = [];
  const browser = {
    Audio: class {
      play() { played.push(this.src); }
      pause() { this.paused = true; }
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { speak: u => spoken.push(u), cancel() {} },
    AudioContext: class {
      state = 'suspended';
      currentTime = 1;
      async resume() { this.state = 'running'; }
      createOscillator() {
        const pitches = [];
        const oscillator = {
          frequency: {
            setValueAtTime: hz => pitches.push(hz),
            exponentialRampToValueAtTime: hz => pitches.push(hz),
          },
          connect: node => node,
          start: time => tones.push({ pitches, time, oscillator }),
          stop: time => { oscillator.end = time; },
        };
        return oscillator;
      }
      createGain() {
        return { connect() {}, gain: {
          setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
        } };
      }
    },
  };
  const sound = createReviewSound({ enabled, getAudioUrl }, browser);
  return { sound, browser, played, spoken, tones };
}

test('one reading per appearance, including re-entry and explicit replay', async () => {
  const { sound, played } = setup();
  await sound.show(first);
  await sound.show({ ...first });
  assert.deepEqual(played, ['one']);
  await sound.speak(first.word);
  sound.leave();
  await sound.show(first);
  await sound.show(second);
  assert.deepEqual(played, ['one', 'one', 'one', 'two']);
});

test('blocked autoplay retries once during the next gesture and reuses the same element', async () => {
  const { sound, browser, played, spoken } = setup();
  let blocked;
  browser.Audio.prototype.play = function () {
    if (!blocked) {
      blocked = this;
      throw new DOMException('Gesture required', 'NotAllowedError');
    }
    assert.equal(this, blocked);
    played.push(this.src);
  };
  await sound.show(first);
  assert.equal(played.length + spoken.length, 0);
  sound.unlock();
  sound.unlock();
  assert.deepEqual(played, ['one']);
});

test('late lookups cannot speak after grading, leaving review or muting', async () => {
  for (const action of ['next', 'leave', 'mute', 'grade']) {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const { sound, played, spoken } = setup(word => word === 'one' ? promise : word);
    const pending = sound.show(first);
    if (action === 'next') await sound.show(second);
    if (action === 'leave') sound.leave();
    if (action === 'mute') sound.setEnabled(false);
    if (action === 'grade') sound.grade(RATING.GOOD);
    resolve('one');
    await pending;
    assert.deepEqual(played, action === 'next' ? ['two'] : []);
    assert.deepEqual(spoken, []);
  }
});

test('speech fallback retries only for the current card and is cancelled on mute', async () => {
  const { sound, browser, spoken } = setup(() => { throw new Error('offline'); });
  await sound.show(first);
  assert.equal(spoken[0].text, 'one');
  spoken[0].onerror({ error: 'not-allowed' });
  sound.unlock();
  assert.equal(spoken.length, 2);
  let cancelled = false;
  browser.speechSynthesis.cancel = () => { cancelled = true; };
  spoken[1].onerror({ error: 'not-allowed' });
  sound.setEnabled(false);
  sound.unlock();
  assert.ok(cancelled);
  assert.equal(spoken.length, 2);
});

test('grades use short descending, level and ascending glides with a muteable tail', () => {
  const { sound, tones } = setup();
  sound.unlock();
  for (const rating of [RATING.AGAIN, RATING.HARD, RATING.GOOD]) {
    sound.grade(rating);
    const { oscillator, time } = tones.at(-1);
    assert.ok(oscillator.end > time && oscillator.end - time < 0.2);
  }
  assert.deepEqual(tones.map(({ pitches: [a, b] }) => Math.sign(b - a)), [-1, 0, 1]);
  sound.setEnabled(false);
  assert.equal(tones.at(-1).oscillator.end, undefined);
});

test('muted mode blocks lookup, replay and grading until enabled', async () => {
  let lookups = 0;
  const { sound, tones, played } = setup(word => { lookups++; return word; }, false);
  await sound.show(first);
  await sound.speak(first.word);
  sound.grade(RATING.AGAIN);
  assert.equal(lookups + tones.length, 0);
  sound.setEnabled(true);
  await sound.show(second);
  assert.deepEqual(played, ['two']);
});

test('pronunciation fetch skips example services and preserves the full dictionary cache', async () => {
  let calls = 0;
  const cache = {};
  const result = await fetchDictionaryContext('one', {
    cache, pronunciationOnly: true,
    fetchImpl: async () => {
      calls++;
      return { ok: true, json: async () => [{ phonetics: [{ audio: '//example.org/one.mp3' }] }] };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.audioUrl, 'https://example.org/one.mp3');
  assert.deepEqual(cache, {});
});

test('a muted or abandoned retry never reads the old card', async () => {
  const { sound, browser, played } = setup();
  browser.document = { hidden: true };
  await sound.show(first);
  sound.leave();
  browser.document.hidden = false;
  sound.unlock();
  assert.deepEqual(played, []);
  await sound.show(second);
  assert.deepEqual(played, ['two']);
});

test('failed media playback falls back to local English speech', async () => {
  const { sound, browser, spoken } = setup();
  browser.Audio.prototype.play = () => Promise.reject(new Error('unavailable'));
  await sound.show(first);
  assert.deepEqual(spoken.map(u => [u.text, u.lang]), [['one', 'en-US']]);
});

test('a delayed AudioContext resume still sounds exactly once and respects subsequent mute', async () => {
  for (const mute of [false, true]) {
    const { sound, browser, tones } = setup();
    let resume;
    browser.AudioContext.prototype.resume = function () {
      return new Promise(resolve => { resume = () => { this.state = 'running'; resolve(); }; });
    };
    sound.grade(RATING.HARD);
    assert.equal(tones.length, 0);
    if (mute) sound.setEnabled(false);
    resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tones.length, mute ? 0 : 1);
  }
});

test('iOS primes the speech and media paths once, synthesizes three audible PCM cues and re-arms on return', async () => {
  const { browser } = setup();
  const players = [], speech = [], session = { type: 'auto' };
  browser.navigator = { userAgent: 'iPhone', audioSession: session };
  browser.Audio = class {
    constructor() { players.push(this); this.clips = []; }
    play() { this.clips.push(this.src); return Promise.resolve(); }
    pause() { this.paused = true; }
  };
  browser.speechSynthesis.speak = utterance => speech.push(utterance);
  const sound = createReviewSound({ enabled: true, getAudioUrl: word => word }, browser);
  sound.unlock();
  sound.unlock();
  assert.equal(session.type, 'playback');
  assert.equal(players.length, 2);
  assert.equal(speech.length, 1);
  assert.equal(speech[0].volume, 0);
  await sound.show(first);
  assert.equal(players[0].clips.at(-1), 'one');
  for (const rating of [RATING.AGAIN, RATING.HARD, RATING.GOOD]) sound.grade(rating);
  const cues = players[1].clips.slice(1);
  assert.equal(new Set(cues).size, 3);
  for (const url of cues) {
    const buffer = Buffer.from(url.split(',')[1], 'base64');
    assert.equal(buffer.toString('ascii', 0, 4), 'RIFF');
    assert.equal(buffer.readUInt32LE(40), buffer.length - 44);
    assert.equal(buffer.readUInt32LE(40) / buffer.readUInt32LE(28), 0.13);
    const samples = Array.from({ length: (buffer.length - 44) / 2 }, (_, i) => buffer.readInt16LE(44 + 2 * i));
    assert.ok(Math.max(...samples) > 4000 && Math.min(...samples) < -4000);
  }
  sound.suspend();
  assert.ok(players.every(p => p.paused));
  assert.equal(session.type, 'auto');
  sound.unlock();
  assert.equal(speech.length, 2);
  sound.setEnabled(false);
  const previous = players[1].clips.length;
  sound.grade(RATING.GOOD);
  sound.unlock();
  assert.equal(players[1].clips.length, previous);
  assert.equal(session.type, 'auto');
});

test('iPad desktop mode falls back to local speech and oscillator when media playback fails', async () => {
  const { browser, tones, spoken } = setup();
  browser.navigator = { platform: 'MacIntel', maxTouchPoints: 5 };
  browser.Audio.prototype.play = async function () {
    if (this.src === 'one') throw new DOMException('blocked', 'NotAllowedError');
    if (this.src.length > 3000) throw new Error('unavailable');
  };
  const sound = createReviewSound({ enabled: true, getAudioUrl: word => word }, browser);
  sound.unlock();
  await sound.show(first);
  assert.equal(spoken.at(-1).text, 'one');
  sound.grade(RATING.HARD);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tones.length, 1);
});

test('roster preload fetches actual audio once, warms voices and plays a local blob synchronously', async () => {
  const lookups = [], downloads = [], revoked = [];
  const { sound, browser, played } = setup(word => { lookups.push(word); return 'https://example.org/' + word; });
  let warmed = 0;
  browser.speechSynthesis.getVoices = () => { warmed++; };
  browser.URL = { createObjectURL: blob => 'blob:' + blob.url, revokeObjectURL: url => revoked.push(url) };
  browser.fetch = async url => {
    downloads.push(url);
    return { ok: true, blob: async () => ({ size: 256, url }) };
  };
  sound.preload(['one', 'two', 'two']);
  sound.preload(['one', 'two']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lookups, ['one', 'two']);
  assert.equal(warmed, 1);
  assert.equal(downloads.length, 2);
  browser.fetch = () => { throw new Error('now offline'); };
  void sound.show(first);
  assert.deepEqual(played, ['blob:https://example.org/one']);
  sound.preload(['two']);
  assert.deepEqual(revoked, [played[0]]);
  void sound.show(second);
  assert.equal(played[1], 'blob:https://example.org/two');
  sound.setEnabled(false);
  sound.preload(['three']);
  assert.deepEqual(revoked, played);
  assert.equal(lookups.length, 2);
});

test('pending downloads never block local speech or play late, and mute cancels the queue', async () => {
  const { browser, sound, played, spoken } = setup();
  const requests = [];
  browser.fetch = (url, { signal }) => new Promise(resolve => {
    requests.push({ url, signal, resolve });
  });
  sound.preload(['one', 'two', 'three', 'four']);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  void sound.show(first);
  assert.equal(spoken[0].text, 'one');
  sound.setEnabled(false);
  for (const { signal, resolve } of requests) {
    assert.ok(signal.aborted);
    resolve({ ok: false });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.deepEqual(played, []);
});

test('a 404 recording uses a warmed local voice immediately, without retrying the dead URL', async () => {
  const { browser, sound, spoken, played } = setup();
  const voice = { lang: 'en-GB', localService: true };
  browser.speechSynthesis.getVoices = () => [{ lang: 'en-US', localService: false }, voice];
  browser.fetch = async () => ({ ok: false, status: 404 });
  sound.preload(['one']);
  await new Promise(resolve => setImmediate(resolve));
  sound.unlock();
  assert.equal(spoken[0].volume, 0);
  void sound.show(first);
  assert.equal(spoken[1].text, 'one');
  assert.equal(spoken[1].voice, voice);
  assert.deepEqual(played, []);
});

test('flipping reads the word again once, ignoring rerenders and muted flips', async () => {
  const { sound, played, spoken } = setup();
  await sound.show(first);
  await sound.show(first, true);
  await sound.show({ ...first }, true);
  assert.deepEqual(played, ['one', 'one']);
  await sound.show(second);
  sound.setEnabled(false);
  await sound.show(second, true);
  assert.deepEqual(played, ['one', 'one', 'two']);
  assert.deepEqual(spoken, []);
});
