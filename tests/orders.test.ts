import test from 'node:test';
import assert from 'node:assert/strict';
import { GET as getOrdersHealth } from '../api/orders-health.ts';
import {
  DAY_MS,
  HOUR_MS,
  createSeedOrders,
  getServerSeedOrder,
  isDamageReportEligible,
  isReturnEligible,
} from '../shared/orders.ts';
import {
  ORDERS_STORAGE_KEY,
  loadDemoOrders,
  resetDemoOrders,
  saveDemoOrderStatus,
  type StorageLike,
} from '../src/orders/orderStore.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

const FIXED_NOW = Date.UTC(2026, 11, 30, 7, 30, 0); // 2026-12-30T13:00:00 IST approx

test('Seeds exactly the six specified Aura Skincare mock orders', () => {
  const orders = createSeedOrders(FIXED_NOW);
  assert.strictEqual(orders.length, 6);

  assert.deepStrictEqual(
    orders.map((o) => [
      o.orderId,
      o.customerName,
      o.phoneLast4,
      o.item,
      o.valueFormatted,
      o.paymentMethod,
      o.status,
      o.courier,
      o.trackingId,
    ]),
    [
      ['ORD-101', 'Priya Sharma', '4321', 'Vitamin C Serum (30ml)', '₹699', 'Prepaid', 'Out for Delivery', 'BlueDart', 'BD-982103'],
      ['ORD-102', 'Rahul Verma', '8890', 'Hydrating Sunscreen SPF 50', '₹499', 'Prepaid', 'Delivered', 'Delhivery', 'DL-441029'],
      ['ORD-103', 'Ananya Patel', '1177', 'Green Tea Face Wash + Toner', '₹850', 'COD', 'Processing', null, null],
      ['ORD-104', 'Karan Mehta', '5602', 'Night Repair Cream', '₹1,250', 'Prepaid', 'Delivered', 'BlueDart', 'BD-982377'],
      ['ORD-105', 'Sneha Iyer', '7345', 'Skincare Gift Box', '₹2,799', 'Prepaid', 'Shipped', 'Delhivery', 'DL-441506'],
      ['ORD-106', 'Imran Khan', '2468', 'Rose Toner (glass bottle)', '₹450', 'COD', 'Delivered', 'BlueDart', 'BD-982410'],
    ],
  );
});

test('Relative delivery and order timestamps calculate accurately from a fixed reference time', () => {
  const orders = createSeedOrders(FIXED_NOW);
  const byId = new Map(orders.map((o) => [o.orderId, o]));

  assert.strictEqual(byId.get('ORD-102')?.deliveredAtMs, FIXED_NOW - 14 * DAY_MS);
  assert.strictEqual(byId.get('ORD-103')?.orderedAtMs, FIXED_NOW - 3 * HOUR_MS);
  assert.strictEqual(byId.get('ORD-104')?.deliveredAtMs, FIXED_NOW - 3 * DAY_MS);
  assert.strictEqual(byId.get('ORD-105')?.expectedDeliveryAtMs, FIXED_NOW + 2 * DAY_MS);
  assert.strictEqual(byId.get('ORD-106')?.deliveredAtMs, FIXED_NOW - 1 * DAY_MS);

  const ord101Expected = new Date(byId.get('ORD-101')!.expectedDeliveryAtMs!);
  assert.strictEqual(ord101Expected.getHours(), 18);
  assert.strictEqual(ord101Expected.getMinutes(), 0);
});

test('ORD-102: return is not eligible (delivered 14 days ago)', () => {
  const ord102 = getServerSeedOrder('ORD-102', FIXED_NOW)!;
  assert.strictEqual(isReturnEligible(ord102, FIXED_NOW), false);
});

test('ORD-104: return is eligible (delivered 3 days ago) and damage-report window has expired', () => {
  const ord104 = getServerSeedOrder('ORD-104', FIXED_NOW)!;
  assert.strictEqual(isReturnEligible(ord104, FIXED_NOW), true);
  assert.strictEqual(isDamageReportEligible(ord104, FIXED_NOW), false);
});

test('ORD-106: damage report is eligible (delivered yesterday, within 48 hours)', () => {
  const ord106 = getServerSeedOrder('ORD-106', FIXED_NOW)!;
  assert.strictEqual(isDamageReportEligible(ord106, FIXED_NOW), true);
  assert.strictEqual(isReturnEligible(ord106, FIXED_NOW), true);
});

test('Exact 7-day return and 48-hour damage boundaries are enforced in code', () => {
  const ord106 = getServerSeedOrder('ORD-106', FIXED_NOW)!;
  const exact48hNow = ord106.deliveredAtMs! + 48 * HOUR_MS;
  assert.strictEqual(isDamageReportEligible(ord106, exact48hNow), true);
  assert.strictEqual(isDamageReportEligible(ord106, exact48hNow + 1), false);

  const exact7dNow = ord106.deliveredAtMs! + 7 * DAY_MS;
  assert.strictEqual(isReturnEligible(ord106, exact7dNow), true);
  assert.strictEqual(isReturnEligible(ord106, exact7dNow + 1), false);
});

test('ORD-103 displays 3–5 business days estimate and has no invented exact delivery date', () => {
  const ord103 = getServerSeedOrder('ORD-103', FIXED_NOW)!;
  assert.strictEqual(ord103.status, 'Processing');
  assert.strictEqual(ord103.deliveredAtMs, null);
  assert.strictEqual(ord103.expectedDeliveryAtMs, null);
  assert.strictEqual(ord103.deliveryEstimate, '3–5 business days');
});

test('Reset restores the original six orders after local modifications', () => {
  const storage = createMemoryStorage();
  saveDemoOrderStatus('ORD-103', 'Cancelled', storage, FIXED_NOW);
  const modified = loadDemoOrders(storage, FIXED_NOW);
  assert.strictEqual(modified.orders.find((o) => o.orderId === 'ORD-103')?.status, 'Cancelled');

  const resetResult = resetDemoOrders(storage, FIXED_NOW);
  assert.strictEqual(resetResult.ok, true);
  assert.strictEqual(resetResult.orders.length, 6);
  assert.strictEqual(resetResult.orders.find((o) => o.orderId === 'ORD-103')?.status, 'Processing');
});

test('Relative delivery times stay dynamic when loaded days later without freezing timestamps', () => {
  const storage = createMemoryStorage();
  saveDemoOrderStatus('ORD-103', 'Cancelled', storage, FIXED_NOW);

  // Load 5 days later: ORD-103 stays Cancelled, while ORD-106 is STILL "Delivered yesterday"
  const fiveDaysLater = FIXED_NOW + 5 * DAY_MS;
  const loadedLater = loadDemoOrders(storage, fiveDaysLater);
  const ord103Later = loadedLater.orders.find((o) => o.orderId === 'ORD-103')!;
  const ord106Later = loadedLater.orders.find((o) => o.orderId === 'ORD-106')!;

  assert.strictEqual(ord103Later.status, 'Cancelled');
  assert.strictEqual(ord103Later.deliveryEstimate, 'Cancelled');
  assert.strictEqual(ord106Later.deliveredAtMs, fiveDaysLater - 1 * DAY_MS);
  assert.strictEqual(ord106Later.deliveryEstimate, 'Delivered yesterday');
  assert.strictEqual(isDamageReportEligible(ord106Later, fiveDaysLater), true);
});

test('Corrupt localStorage JSON does not crash and falls back safely to fresh demo orders', () => {
  const storage = createMemoryStorage();
  storage.setItem(ORDERS_STORAGE_KEY, '{corrupt json!!!');

  const loaded = loadDemoOrders(storage, FIXED_NOW);
  assert.strictEqual(loaded.orders.length, 6);
  assert.match(loaded.storageWarning ?? '', /invalid|restored/i);
});

test('Full / quota-exceeded localStorage does not crash on save, load, or reset', () => {
  const fullStorage: StorageLike = {
    getItem: () => null,
    setItem: () => {
      const err = new Error('QuotaExceededError');
      err.name = 'QuotaExceededError';
      throw err;
    },
    removeItem: () => {
      throw new Error('Storage locked');
    },
  };

  const saved = saveDemoOrderStatus('ORD-103', 'Cancelled', fullStorage, FIXED_NOW);
  assert.strictEqual(saved.ok, false);
  assert.strictEqual(saved.orders.find((o) => o.orderId === 'ORD-103')?.status, 'Cancelled');
  assert.match(saved.storageWarning ?? '', /full|quota/i);

  const reset = resetDemoOrders(fullStorage, FIXED_NOW);
  assert.strictEqual(reset.ok, false);
  assert.strictEqual(reset.orders.length, 6);
});

test('Browser-modified order status in localStorage cannot affect server-owned order facts', () => {
  const storage = createMemoryStorage();
  // Malicious/tampered localStorage edit turning ORD-101 from Out for Delivery into Processing
  storage.setItem(
    ORDERS_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      statusOverrides: { 'ORD-101': 'Processing' },
    }),
  );

  const browserOrders = loadDemoOrders(storage, FIXED_NOW).orders;
  assert.strictEqual(browserOrders.find((o) => o.orderId === 'ORD-101')?.status, 'Processing');

  // Authoritative server lookup ignores localStorage completely
  const serverOrd101 = getServerSeedOrder('ORD-101', FIXED_NOW);
  assert.strictEqual(serverOrd101?.status, 'Out for Delivery');
});

test('GET /api/orders-health returns only ok and seededOrderCount=6 with zero PII', async () => {
  const response = await getOrdersHealth();
  assert.strictEqual(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepStrictEqual(body, { ok: true, seededOrderCount: 6 });
  const raw = JSON.stringify(body);
  assert.ok(!raw.includes('Priya'));
  assert.ok(!raw.includes('4321'));
});
