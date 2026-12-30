export type PaymentMethod = 'Prepaid' | 'COD';

export type OrderStatus =
  | 'Processing'
  | 'Shipped'
  | 'Out for Delivery'
  | 'Delivered'
  | 'Cancelled';

export interface AuraOrder {
  orderId: string;
  customerName: string;
  phoneLast4: string;
  item: string;
  valueInr: number;
  valueFormatted: string;
  paymentMethod: PaymentMethod;
  status: OrderStatus;
  courier: string | null;
  trackingId: string | null;
  notes: string;
  orderedAtMs: number;
  deliveredAtMs: number | null;
  expectedDeliveryAtMs: number | null;
  deliveryEstimate: string;
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
export const RETURN_WINDOW_MS = 7 * DAY_MS;
export const DAMAGE_REPORT_WINDOW_MS = 48 * HOUR_MS;

const PROCESSING_ESTIMATE = '3–5 business days';

function computeTodayAt6PmMs(nowMs: number): number {
  const date = new Date(nowMs);
  date.setHours(18, 0, 0, 0);
  return date.getTime();
}

/**
 * Generates the authoritative 6 Aura Skincare mock orders with timestamps
 * calculated dynamically relative to `nowMs`.
 * ORD-103 (Processing) never gets an invented exact delivery date.
 */
export function createSeedOrders(nowMs: number = Date.now()): AuraOrder[] {
  return [
    {
      orderId: 'ORD-101',
      customerName: 'Priya Sharma',
      phoneLast4: '4321',
      item: 'Vitamin C Serum (30ml)',
      valueInr: 699,
      valueFormatted: '₹699',
      paymentMethod: 'Prepaid',
      status: 'Out for Delivery',
      courier: 'BlueDart',
      trackingId: 'BD-982103',
      notes: 'BlueDart BD-982103. Expected by 6 PM today.',
      orderedAtMs: nowMs - 2 * DAY_MS,
      deliveredAtMs: null,
      expectedDeliveryAtMs: computeTodayAt6PmMs(nowMs),
      deliveryEstimate: 'Expected by 6 PM today',
    },
    {
      orderId: 'ORD-102',
      customerName: 'Rahul Verma',
      phoneLast4: '8890',
      item: 'Hydrating Sunscreen SPF 50',
      valueInr: 499,
      valueFormatted: '₹499',
      paymentMethod: 'Prepaid',
      status: 'Delivered',
      courier: 'Delhivery',
      trackingId: 'DL-441029',
      notes: 'Delhivery DL-441029. Delivered 14 days ago.',
      orderedAtMs: nowMs - 17 * DAY_MS,
      deliveredAtMs: nowMs - 14 * DAY_MS,
      expectedDeliveryAtMs: null,
      deliveryEstimate: 'Delivered 14 days ago',
    },
    {
      orderId: 'ORD-103',
      customerName: 'Ananya Patel',
      phoneLast4: '1177',
      item: 'Green Tea Face Wash + Toner',
      valueInr: 850,
      valueFormatted: '₹850',
      paymentMethod: 'COD',
      status: 'Processing',
      courier: null,
      trackingId: null,
      notes: 'Ordered 3 hours ago.',
      orderedAtMs: nowMs - 3 * HOUR_MS,
      deliveredAtMs: null,
      expectedDeliveryAtMs: null,
      deliveryEstimate: PROCESSING_ESTIMATE,
    },
    {
      orderId: 'ORD-104',
      customerName: 'Karan Mehta',
      phoneLast4: '5602',
      item: 'Night Repair Cream',
      valueInr: 1250,
      valueFormatted: '₹1,250',
      paymentMethod: 'Prepaid',
      status: 'Delivered',
      courier: 'BlueDart',
      trackingId: 'BD-982377',
      notes: 'BlueDart BD-982377. Delivered 3 days ago.',
      orderedAtMs: nowMs - 6 * DAY_MS,
      deliveredAtMs: nowMs - 3 * DAY_MS,
      expectedDeliveryAtMs: null,
      deliveryEstimate: 'Delivered 3 days ago',
    },
    {
      orderId: 'ORD-105',
      customerName: 'Sneha Iyer',
      phoneLast4: '7345',
      item: 'Skincare Gift Box',
      valueInr: 2799,
      valueFormatted: '₹2,799',
      paymentMethod: 'Prepaid',
      status: 'Shipped',
      courier: 'Delhivery',
      trackingId: 'DL-441506',
      notes: 'Delhivery DL-441506. Expected in 2 days.',
      orderedAtMs: nowMs - 1 * DAY_MS,
      deliveredAtMs: null,
      expectedDeliveryAtMs: nowMs + 2 * DAY_MS,
      deliveryEstimate: 'Expected in 2 days',
    },
    {
      orderId: 'ORD-106',
      customerName: 'Imran Khan',
      phoneLast4: '2468',
      item: 'Rose Toner (glass bottle)',
      valueInr: 450,
      valueFormatted: '₹450',
      paymentMethod: 'COD',
      status: 'Delivered',
      courier: 'BlueDart',
      trackingId: 'BD-982410',
      notes: 'BlueDart BD-982410. Delivered yesterday.',
      orderedAtMs: nowMs - 4 * DAY_MS,
      deliveredAtMs: nowMs - 1 * DAY_MS,
      expectedDeliveryAtMs: null,
      deliveryEstimate: 'Delivered yesterday',
    },
  ];
}

export function getSeededOrderCount(): number {
  return createSeedOrders(0).length;
}

/**
 * Authoritative server-owned seed lookup. Never reads browser localStorage.
 */
export function getServerSeedOrder(
  orderId: string,
  nowMs: number = Date.now(),
): AuraOrder | null {
  const normalized = orderId.trim().toUpperCase();
  const orders = createSeedOrders(nowMs);
  return orders.find((order) => order.orderId === normalized) ?? null;
}

/**
 * Returns true if a delivered order is within the 7-day return window.
 */
export function isReturnEligible(order: AuraOrder, nowMs: number = Date.now()): boolean {
  if (order.status !== 'Delivered' || order.deliveredAtMs === null) {
    return false;
  }
  const elapsedMs = nowMs - order.deliveredAtMs;
  return elapsedMs >= 0 && elapsedMs <= RETURN_WINDOW_MS;
}

/**
 * Returns true if a delivered order is within the 48-hour damaged/defective window.
 */
export function isDamageReportEligible(order: AuraOrder, nowMs: number = Date.now()): boolean {
  if (order.status !== 'Delivered' || order.deliveredAtMs === null) {
    return false;
  }
  const elapsedMs = nowMs - order.deliveredAtMs;
  return elapsedMs >= 0 && elapsedMs <= DAMAGE_REPORT_WINDOW_MS;
}
