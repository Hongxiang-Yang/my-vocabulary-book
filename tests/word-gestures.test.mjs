import test from 'node:test';
import assert from 'node:assert/strict';
import { bindDoubleTap, bindSentenceWordLookup } from '../src/word-gestures.js';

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

function tapping(type) {
  const handlers = {};
  const addEventListener = (key, callback) => { handlers[key] = callback; };
  const front = { ownerDocument: { addEventListener, defaultView: { addEventListener } }, contains: target => target === front };
  let flips = 0;
  const reset = bindDoubleTap(front, () => flips++);
  function fire(key, timeStamp, x = 0, extra = {}) {
    handlers[key]({ timeStamp, clientX: x, clientY: 0, pointerId: 1, pointerType: type,
      target: front, isPrimary: true, button: 0, ...extra });
  }
  function tap(time, x = 0) {
    fire('pointerdown', time, x);
    fire('pointerup', time + 40, x);
  }
  return { fire, reset, tap, count: () => flips };
}

test('mouse and touch require two nearby short taps, with no extra flip on a third', () => {
  for (const type of ['touch', 'mouse']) {
    const { tap, count } = tapping(type);
    tap(0);
    assert.equal(count(), 0);
    tap(260, 12);
    assert.equal(count(), 1);
    tap(380, 12);
    assert.equal(count(), 1);
  }
});

test('a slow tap, distant tap, long press, drag, cancellation or card change cannot complete a pair', () => {
  for (const action of ['slow', 'far', 'hold', 'drag', 'cancel', 'change', 'outside', 'secondary']) {
    const { tap, reset, fire, count } = tapping('touch');
    tap(0);
    if (action === 'slow') tap(500);
    if (action === 'far') tap(130, 80);
    if (action === 'hold') { fire('pointerdown', 110); fire('pointerup', 750); tap(850); }
    if (action === 'drag') {
      fire('pointerdown', 100); fire('pointermove', 110, 40); fire('pointerup', 140); tap(220);
    }
    if (action === 'cancel') { fire('pointerdown', 100); fire('pointercancel', 120); tap(170); }
    if (action === 'change') { reset(); tap(150); }
    if (action === 'outside') { fire('pointerdown', 100, 0, { target: null }); tap(150); }
    if (action === 'secondary') { fire('pointerdown', 100, 0, { isPrimary: false }); tap(150); }
    assert.equal(count(), 0, action);
  }
});
