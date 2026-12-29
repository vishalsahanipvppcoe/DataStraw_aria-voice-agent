import test from 'node:test';
import assert from 'node:assert/strict';

test('Node test runner executes TypeScript tests natively', () => {
  const brand: string = 'Aura Skincare';
  assert.strictEqual(brand, 'Aura Skincare');
});
