import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RATING, ratingFromSwipe } from '../src/srs.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

test('manifest.webmanifest is valid standalone PWA config with existing PNG icons', () => {
  const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, '单词书');
  assert.equal(manifest.short_name, '单词书');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const purposes = new Set(manifest.icons.map(i => i.purpose));
  assert.ok(purposes.has('any'));
  assert.ok(purposes.has('maskable'));

  for (const icon of manifest.icons) {
    const file = resolve(ROOT, icon.src.replace(/^\.\//, ''));
    assert.ok(existsSync(file), `Missing manifest icon: ${icon.src}`);
    assert.equal(icon.type, 'image/png');
  }
});

test('index.html declares iOS apple-touch-icons and removes 7-day chart from Today', () => {
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('rel="manifest" href="./manifest.webmanifest"'));
  assert.ok(html.includes('apple-mobile-web-app-capable'));
  assert.ok(html.includes('sizes="180x180" href="./icons/apple-touch-icon.png"'));
  assert.ok(existsSync(resolve(ROOT, 'icons/apple-touch-icon.png')));
  assert.ok(existsSync(resolve(ROOT, 'icons/apple-touch-icon-167.png')));
  assert.ok(existsSync(resolve(ROOT, 'icons/apple-touch-icon-152.png')));
  assert.ok(!html.includes('id="forecastBars"'), '7-day forecast chart must be removed from Today view');
  assert.ok(html.includes('id="meForecastLine"'), 'Me view should keep quiet 1-line 7-day summary');
  assert.ok(!html.includes('暂无原句 · 可补充'), 'Verbose repeating placeholder badge must be removed');
});

test('sw.js precache list contains only existing files and bypasses GAS API', () => {
  const sw = readFileSync(resolve(ROOT, 'sw.js'), 'utf8');
  const match = sw.match(/const APP_SHELL_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'APP_SHELL_ASSETS not found in sw.js');
  const assets = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(assets.length >= 10);

  for (const asset of assets) {
    if (asset === './') continue;
    const file = resolve(ROOT, asset.replace(/^\.\//, ''));
    assert.ok(existsSync(file), `Missing SW precache asset: ${asset}`);
  }
  assert.ok(sw.includes('script.google.com'), 'SW must explicitly bypass live GAS endpoints');
});

test('ratingFromSwipe respects exact threshold boundaries', () => {
  assert.equal(ratingFromSwipe(-88, 88), RATING.AGAIN);
  assert.equal(ratingFromSwipe(-87, 88), null);
  assert.equal(ratingFromSwipe(0, 88), null);
  assert.equal(ratingFromSwipe(87, 88), null);
  assert.equal(ratingFromSwipe(88, 88), RATING.GOOD);
});

test('dominant downward swipes grade hard, with no upward, short or diagonal grades', () => {
  assert.equal(ratingFromSwipe(8, 88, 88), RATING.HARD);
  assert.equal(ratingFromSwipe(0, 88, 87), null);
  assert.equal(ratingFromSwipe(4, 88, -100), null);
  assert.equal(ratingFromSwipe(110, 88, 110), null);
  assert.equal(ratingFromSwipe(-110, 88, 90), null);
  assert.equal(ratingFromSwipe(-110, 88, 10), RATING.AGAIN);
  assert.equal(ratingFromSwipe(110, 88, -10), RATING.GOOD);
});
