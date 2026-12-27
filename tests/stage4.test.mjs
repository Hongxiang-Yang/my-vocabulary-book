import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  extractContainingSentence,
  isUsableSentence,
} from '../src/context.js';
import { extractMetaFromRecord } from '../src/schema.js';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

test('B&W logo palette, restored blue UI theme, 单词书 name, hv-shell-v11, and no flipBtn', () => {
  const manifest = JSON.parse(readFileSync(resolve(ROOT, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.background_color, '#000000');
  assert.equal(manifest.theme_color, '#000000');
  assert.equal(manifest.name, '单词书');
  assert.equal(manifest.short_name, '单词书');

  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('content="#101216"'));
  assert.ok(html.includes('<title>单词书</title>'));
  assert.ok(!html.includes('id="flipBtn"'), 'Duplicate 显示释义 button must be removed');
  assert.ok(!html.includes('语料本'), 'Old app name 语料本 must be replaced with 单词书');

  const css = readFileSync(resolve(ROOT, 'style.css'), 'utf8');
  assert.ok(css.includes('--accent: #0b6bcb;'));
  assert.ok(css.includes('--accent: #4c9aff;'));

  const sw = readFileSync(resolve(ROOT, 'sw.js'), 'utf8');
  assert.ok(sw.includes('hv-shell-v11'));
  assert.ok(sw.includes('en.wiktionary.org'));
  assert.ok(sw.includes('api.tatoeba.org'));

  assert.equal(existsSync(resolve(ROOT, 'app.js')), false, 'Legacy root app.js must be removed');
  assert.equal(existsSync(resolve(ROOT, 'diagnostics.html')), false, 'Dev diagnostics.html must be removed');
});

test('isUsableSentence filters out short collocation fragments', () => {
  assert.equal(isUsableSentence('traumatic tetanus'), false);
  assert.equal(isUsableSentence('too short'), false);
  assert.equal(isUsableSentence('We amended the rules so that we could admit more members.'), true);
});

test('extractContainingSentence isolates exact sentence from multi-sentence paragraph', () => {
  const para = 'First we normalize the input tensor. Our cross-modal ablation study mitigates domain shift. Finally we report variance.';
  const target = 'domain shift';
  const start = para.indexOf(target);
  const extracted = extractContainingSentence(para, start, start + target.length);
  assert.equal(extracted, 'Our cross-modal ablation study mitigates domain shift.');
});

test('extractMetaFromRecord preserves source_ref provenance field', () => {
  const meta = extractMetaFromRecord({
    word: 'ablate',
    source_ref: 'NeurIPS 2025 §3.2',
    context_sentence: 'We ablate the layer.',
    context_source: 'user',
  });
  assert.equal(meta.source_ref, 'NeurIPS 2025 §3.2');
});
