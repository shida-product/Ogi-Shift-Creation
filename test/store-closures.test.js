import test from 'node:test';
import assert from 'node:assert/strict';
import { isStoreClosed, getStoreClosure } from '../js/store-closures.js';

test('恵比寿は 2026-12-30〜2027-01-03 が休業（12/29 まで営業、1/4 から営業）', () => {
  assert.equal(isStoreClosed('ebisu', '2026-12-29'), false);
  assert.equal(isStoreClosed('ebisu', '2026-12-30'), true);
  assert.equal(isStoreClosed('ebisu', '2027-01-01'), true);
  assert.equal(isStoreClosed('ebisu', '2027-01-03'), true);
  assert.equal(isStoreClosed('ebisu', '2027-01-04'), false);
});

test('渋谷は 2026-12-31〜2027-01-04 が休業（12/30 まで営業、1/5 から営業）', () => {
  assert.equal(isStoreClosed('shibuya', '2026-12-30'), false);
  assert.equal(isStoreClosed('shibuya', '2026-12-31'), true);
  assert.equal(isStoreClosed('shibuya', '2027-01-04'), true);
  assert.equal(isStoreClosed('shibuya', '2027-01-05'), false);
});

test('未知の店舗や期間外は休業扱いしない', () => {
  assert.equal(isStoreClosed('unknown', '2027-01-01'), false);
  assert.equal(getStoreClosure('ebisu', '2027-06-01'), null);
  assert.equal(getStoreClosure('ebisu', '2027-01-01').label, '年末年始休業');
});
