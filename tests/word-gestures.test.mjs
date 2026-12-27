import test from 'node:test';
import assert from 'node:assert/strict';
import { bindSentenceWordLookup } from '../src/word-gestures.js';

function setup(hover = true) {
  const listeners = {};
  const addEventListener = (type, fn) => (listeners[type] ??= []).push(fn);
  const timers = new Map();
  let now = 0;
  const win = {
    addEventListener,
    matchMedia: () => ({ matches: hover }),
    setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  const card = { addEventListener, ownerDocument: { addEventListener, defaultView: win } };
  const word = { isConnected: true, closest: selector => selector === '.ctx-word' ? word : null };
  const calls = [];
  const gestures = bindSentenceWordLookup(card, (el, held) => {
    assert.equal(el, word);
    calls.push(held ? 'hold' : 'mouse');
  });
  function fire(type, props = {}) {
    let stopped = false;
    const event = {
      target: word, pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: 0, clientY: 0,
      stopPropagation() { stopped = true; }, ...props,
    };
    for (const fn of listeners[type] || []) fn(event);
    return stopped;
  }
  function tick(ms) {
    now += ms;
    for (const [fn, deadline] of timers) {
      if (deadline <= now) { timers.delete(fn); fn(); }
    }
  }
  return { calls, fire, tick, gestures };
}

test('touch never previews on hover or compatibility clicks, even with a fine pointer attached', () => {
  for (const hover of [false, true]) {
    for (const pointerType of ['touch', 'mouse', undefined]) {
      const { calls, fire, tick, gestures } = setup(hover);
      fire('pointerover');
      tick(500);
      fire('pointerdown');
      tick(100);
      fire('pointerup');
      fire('mouseover');
      assert.equal(fire('click', { pointerType }), false, 'tap must reach the flip handler');
      tick(600);
      assert.deepEqual(calls, []);
      assert.equal(gestures.suppressNextFlip(), false);
    }
  }
});

test('a sustained hold looks up once and suppresses only the release click', () => {
  const { calls, fire, tick, gestures } = setup();
  fire('pointerdown');
  tick(449);
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, ['hold']);
  tick(1500);
  fire('pointerup');
  fire('click', { pointerType: undefined });
  assert.equal(gestures.suppressNextFlip(), true);
  fire('pointerdown');
  fire('pointerup');
  assert.equal(gestures.suppressNextFlip(), false);
  assert.deepEqual(calls, ['hold']);
});

test('horizontal swipes, scroll, cancellation and leaving review cancel pending holds', () => {
  for (const action of [-95, 95, 'scroll', 'pointercancel', 'blur', 'leave']) {
    const { calls, fire, tick, gestures } = setup();
    fire('pointerdown');
    if (typeof action === 'number') fire('pointermove', { clientX: action });
    else if (action === 'scroll') fire('pointermove', { clientY: 20 });
    else if (action === 'leave') gestures.cancel();
    else fire(action);
    tick(650);
    assert.deepEqual(calls, []);
  }
});

test('only a hovering mouse opens a delayed preview and touch cancels an outstanding preview', () => {
  const mouse = { pointerType: 'mouse' };
  const { calls, fire, tick } = setup();
  fire('pointerover', mouse);
  tick(300);
  fire('pointerout', mouse);
  tick(200);
  fire('pointerover', mouse);
  fire('pointerdown');
  fire('pointerup');
  tick(500);
  assert.deepEqual(calls, []);
  fire('pointerover', mouse);
  tick(449);
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, ['mouse']);
});

test('desktop mouse click opens immediately without a duplicate preview or flip', () => {
  const mouse = { pointerType: 'mouse' };
  const { calls, fire, tick } = setup();
  fire('pointerover', mouse);
  fire('pointerdown', mouse);
  fire('pointerup', mouse);
  assert.equal(fire('click', mouse), true);
  assert.deepEqual(calls, ['mouse']);
  tick(600);
  assert.deepEqual(calls, ['mouse']);
});
