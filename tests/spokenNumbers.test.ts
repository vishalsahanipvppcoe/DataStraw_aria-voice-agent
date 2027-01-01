import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCustomerOrderIds,
  extractCustomerPhoneLast4s,
  parseOrderId,
  parsePhoneLast4,
} from '../shared/spokenNumbers.ts';

test('parseOrderId handles exact, spoken English, Hindi, Devanagari, and Chrome STT variants', () => {
  assert.deepStrictEqual(parseOrderId('ORD-103'), {
    orderId: 'ORD-103',
    needsReadBack: false,
    source: 'exact',
  });

  assert.deepStrictEqual(parseOrderId('Mirror order o r d103 digits double 177'), {
    orderId: 'ORD-103',
    needsReadBack: true,
    source: 'spoken',
  });

  assert.deepStrictEqual(parseOrderId('Where is my order one zero three?'), {
    orderId: 'ORD-103',
    needsReadBack: true,
    source: 'spoken',
  });

  assert.deepStrictEqual(parseOrderId('ऑर्डर एक शून्य तीन'), {
    orderId: 'ORD-103',
    needsReadBack: true,
    source: 'spoken',
  });

  assert.deepStrictEqual(parseOrderId('ऑर्डर १०३'), {
    orderId: 'ORD-103',
    needsReadBack: true,
    source: 'spoken',
  });

  assert.deepStrictEqual(parseOrderId('Order nine nine nine'), {
    orderId: 'ORD-999',
    needsReadBack: true,
    source: 'spoken',
  });

  assert.strictEqual(parseOrderId('What is your shipping policy?').orderId, null);
});

test('parsePhoneLast4 handles English words, double digits, Hindi words, and साथ homophone', () => {
  assert.deepStrictEqual(parsePhoneLast4('1177'), {
    digits: '1177',
    needsReadBack: false,
    usedHomophoneCorrection: false,
  });

  assert.deepStrictEqual(parsePhoneLast4('one one seven seven'), {
    digits: '1177',
    needsReadBack: true,
    usedHomophoneCorrection: false,
  });

  // Chrome output: "double one seven seven" collapsed to "double 177"
  assert.deepStrictEqual(parsePhoneLast4('digits double 177'), {
    digits: '1177',
    needsReadBack: true,
    usedHomophoneCorrection: false,
  });

  // Hindi Chrome output: "सात सात" transcribed as "साथ साथ"
  assert.deepStrictEqual(parsePhoneLast4('फोन एक एक साथ साथ'), {
    digits: '1177',
    needsReadBack: true,
    usedHomophoneCorrection: true,
  });

  assert.deepStrictEqual(parsePhoneLast4('४३२१'), {
    digits: '4321',
    needsReadBack: false,
    usedHomophoneCorrection: false,
  });

  assert.strictEqual(parsePhoneLast4('only 12').digits, null);
});

test('extractCustomerOrderIds and extractCustomerPhoneLast4s combine half-given details across turns', () => {
  const turns = ['Where is my order one zero three?', 'one one seven seven'];
  assert.deepStrictEqual(extractCustomerOrderIds(turns), ['ORD-103']);
  assert.deepStrictEqual(extractCustomerPhoneLast4s(turns), ['1177']);

  // Order ID 103 must not be treated as a 4-digit phone suffix
  assert.deepStrictEqual(extractCustomerPhoneLast4s(['Check ORD-103']), []);

  // Bare 3-digit codes count as order IDs, while shipping amounts & 4-digit phones do not
  assert.deepStrictEqual(extractCustomerOrderIds(['103']), ['ORD-103']);
  assert.deepStrictEqual(extractCustomerOrderIds(['one zero three']), ['ORD-103']);
  assert.deepStrictEqual(extractCustomerOrderIds(['What about ₹499 shipping?']), []);
  assert.deepStrictEqual(extractCustomerOrderIds(['1177']), []);

  // Phone suffixes and currency values in sentences mentioning "order" must never become ORD-XXX
  assert.deepStrictEqual(extractCustomerOrderIds(['Check order 103, phone 1177']), ['ORD-103']);
  assert.deepStrictEqual(
    extractCustomerOrderIds(['The phone for my order ends in 1177']),
    [],
  );
  assert.deepStrictEqual(
    extractCustomerOrderIds(['Is shipping free if my order is 499?']),
    [],
  );
});
