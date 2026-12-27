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
  const gestures = bindSentenceWordLookup(card, el => {
    assert.equal(el, word);
    calls.push('hold');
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

const mouse = { pointerType: 'mouse', button: 0, buttons: 1 };

test('hover alone and a short click followed by hovering never open a lookup', () => {
  const { calls, fire, tick, gestures } = setup();
  fire('pointerover', { ...mouse, buttons: 0 });
  tick(5000);
  assert.deepEqual(calls, []);
  fire('pointerdown', mouse);
  tick(999);
  fire('pointerup', { ...mouse, buttons: 0 });
  assert.equal(fire('click', mouse), false);
  tick(5000);
  assert.deepEqual(calls, []);
  assert.equal(gestures.suppressNextFlip(), false);
});

test('left mouse hold on the same word opens once after one second without flipping', () => {
  const { calls, fire, tick, gestures } = setup();
  fire('pointerdown', mouse);
  fire('pointermove', { ...mouse, clientX: 2 });
  tick(999);
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, ['hold']);
  tick(2000);
  fire('pointerup', { ...mouse, buttons: 0 });
  fire('click', mouse);
  assert.equal(gestures.suppressNextFlip(), true);
  assert.deepEqual(calls, ['hold']);
});

test('leaving the word, dragging, losing the button or focus cancels mouse lookup', () => {
  for (const event of ['pointerout', 'drag', 'release', 'pointercancel', 'blur']) {
    const { calls, fire, tick } = setup();
    fire('pointerdown', mouse);
    tick(800);
    if (event === 'drag') fire('pointermove', { ...mouse, clientX: 90 });
    else if (event === 'release') fire('pointermove', { ...mouse, buttons: 0 });
    else fire(event, mouse);
    fire('pointerover', mouse);
    tick(1500);
    assert.deepEqual(calls, []);
  }
});

test('secondary mouse buttons do not start lookup', () => {
  const { calls, fire, tick } = setup();
  for (const button of [1, 2]) {
    fire('pointerdown', { ...mouse, button });
    tick(2000);
  }
  assert.deepEqual(calls, []);
});
