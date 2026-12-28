const MOUSE_HOLD_MS = 1000;
const TOUCH_HOLD_MS = 450;

// Only a sustained press can open a definition. Hover and compatibility
// clicks from touch browsers never start a lookup.
export function bindSentenceWordLookup(card, lookup) {
  const doc = card.ownerDocument;
  const win = doc.defaultView;
  let timer, hold;
  let held = false;

  function cancel() {
    win.clearTimeout(timer);
    hold = null;
  }

  doc.addEventListener('pointerdown', () => {
    cancel();
    held = false;
  }, true);

  card.addEventListener('pointerdown', e => {
    const mouse = e.pointerType === 'mouse';
    if (!e.isPrimary || (mouse && e.button !== 0)) return;
    const word = e.target.closest('.ctx-word');
    if (!word) return;
    hold = { id: e.pointerId, word, mouse, x: e.clientX, y: e.clientY };
    timer = win.setTimeout(() => {
      hold = null;
      if (!word.isConnected) return;
      held = true;
      lookup(word);
    }, mouse ? MOUSE_HOLD_MS : TOUCH_HOLD_MS);
  });

  // The swipe handler can capture the pointer away from the sentence.
  doc.addEventListener('pointermove', e => {
    if (!hold || hold.id !== e.pointerId) return;
    if (hold.mouse && !(e.buttons & 1)) return cancel();
    if (Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 10) cancel();
  }, true);
  for (const type of ['pointerup', 'pointercancel']) {
    doc.addEventListener(type, e => {
      if (hold?.id === e.pointerId) cancel();
    }, true);
  }
  win.addEventListener('blur', cancel);

  card.addEventListener('contextmenu', e => {
    if (e.target.closest('.ctx-word')) e.preventDefault();
  });

  // Even a small movement can leave a short word. Re-entering it while
  // still holding the button must not restart the timer.
  card.addEventListener('pointerout', e => {
    if (hold?.mouse && hold.id === e.pointerId && e.target === hold.word) cancel();
  });

  return {
    cancel,
    // Keep the release click suppressed even when the press lasts for
    // several seconds. A fresh pointerdown always starts a new gesture.
    suppressNextFlip() {
      const suppress = held;
      held = false;
      return suppress;
    },
  };
}

// Use pointer releases, not both click and dblclick: iOS can synthesize mouse
// events after a tap. A hold, drag or a different target breaks the sequence.
export function bindDoubleTap(front, onDoubleTap) {
  const doc = front.ownerDocument;
  let down, last;
  function reset() { down = last = null; }
  function moved(e, origin, limit) {
    return Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > limit;
  }
  doc.addEventListener('pointerdown', e => {
    if (!front.contains(e.target) || !e.isPrimary || e.button !== 0 || down) {
      reset();
      return;
    }
    down = { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp };
  }, true);
  doc.addEventListener('pointermove', e => {
    if (down && down.id === e.pointerId && moved(e, down, 10)) reset();
  }, true);
  doc.addEventListener('pointerup', e => {
    if (!down || e.pointerId !== down.id) return;
    if (!front.contains(e.target) || moved(e, down, 10) || e.timeStamp - down.time > 300) {
      reset();
      return;
    }
    down = null;
    if (last && e.pointerType === last.type && e.timeStamp - last.time <= 360 && !moved(e, last, 36)) {
      reset();
      onDoubleTap();
    } else {
      last = { time: e.timeStamp, x: e.clientX, y: e.clientY, type: e.pointerType };
    }
  }, true);
  doc.addEventListener('pointercancel', reset, true);
  doc.defaultView.addEventListener('blur', reset);
  return reset;
}
