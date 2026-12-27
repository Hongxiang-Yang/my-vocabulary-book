// A hybrid device can report a fine, hovering pointer even during a finger tap.
// Only real mouse pointers may use hover or direct click to look up a word.
export function bindSentenceWordLookup(card, lookup) {
  const doc = card.ownerDocument;
  const win = doc.defaultView;
  const hasMouse = () => win.matchMedia?.('(hover: hover) and (pointer: fine)').matches;
  let timer, hold, lastPointerType;
  let held = false;

  function cancel() {
    win.clearTimeout(timer);
    hold = null;
  }

  doc.addEventListener('pointerdown', e => {
    cancel();
    held = false;
    lastPointerType = e.pointerType;
  }, true);

  card.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' || !e.isPrimary) return;
    const word = e.target.closest('.ctx-word');
    if (!word) return;
    hold = { id: e.pointerId, x: e.clientX, y: e.clientY };
    timer = win.setTimeout(() => {
      hold = null;
      if (!word.isConnected) return;
      held = true;
      lookup(word, true);
    }, 450);
  });

  // The swipe handler can capture the pointer away from the sentence.
  doc.addEventListener('pointermove', e => {
    if (hold?.id !== e.pointerId) return;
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

  card.addEventListener('pointerover', e => {
    if (e.pointerType !== 'mouse' || e.buttons || hold || !hasMouse()) return;
    const word = e.target.closest('.ctx-word');
    if (!word) return;
    cancel();
    timer = win.setTimeout(() => {
      if (word.isConnected && hasMouse()) lookup(word, false);
    }, 450);
  });
  card.addEventListener('pointerout', e => {
    if (e.pointerType === 'mouse' && !hold && e.target.closest('.ctx-word')) cancel();
  });

  // Some browsers send a compatibility MouseEvent with no pointerType after
  // touchend. Require a mouse press even when the click itself looks like one.
  card.addEventListener('click', e => {
    if (lastPointerType !== 'mouse' || (e.pointerType && e.pointerType !== 'mouse')
      || e.sourceCapabilities?.firesTouchEvents || !hasMouse()) return;
    const word = e.target.closest('.ctx-word');
    if (!word) return;
    e.stopPropagation();
    cancel();
    lookup(word, false);
  }, true);

  return {
    cancel,
    // Keep the release click suppressed even when the finger stays down for
    // several seconds. A fresh pointerdown always starts a new gesture.
    suppressNextFlip() {
      const suppress = held;
      held = false;
      return suppress;
    },
  };
}
