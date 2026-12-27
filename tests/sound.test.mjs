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
