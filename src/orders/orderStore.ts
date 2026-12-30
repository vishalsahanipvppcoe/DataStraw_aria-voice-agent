import {
  createSeedOrders,
  type AuraOrder,
  type OrderStatus,
} from '../../shared/orders.ts';

export const ORDERS_STORAGE_KEY = 'aura_skincare_order_mutations_v1';

const VALID_STATUSES = new Set<OrderStatus>([
  'Processing',
  'Shipped',
  'Out for Delivery',
  'Delivered',
  'Cancelled',
]);

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface StoredOrderMutations {
  version: 1;
  statusOverrides: Record<string, OrderStatus>;
}

export interface LoadOrdersResult {
  orders: AuraOrder[];
  storageWarning: string | null;
}

export interface SaveOrdersResult {
  ok: boolean;
  orders: AuraOrder[];
  storageWarning: string | null;
}

function getBrowserStorage(provided?: StorageLike | null): StorageLike | null {
  if (provided !== undefined) {
    return provided;
  }
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function parseMutations(raw: string | null): {
  mutations: StoredOrderMutations;
  corrupt: boolean;
} {
  if (raw === null || raw.trim() === '') {
    return { mutations: { version: 1, statusOverrides: {} }, corrupt: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { mutations: { version: 1, statusOverrides: {} }, corrupt: true };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { mutations: { version: 1, statusOverrides: {} }, corrupt: true };
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || typeof record.statusOverrides !== 'object' || record.statusOverrides === null) {
    return { mutations: { version: 1, statusOverrides: {} }, corrupt: true };
  }

  const cleanOverrides: Record<string, OrderStatus> = {};
  for (const [id, statusVal] of Object.entries(record.statusOverrides as Record<string, unknown>)) {
    if (typeof statusVal === 'string' && VALID_STATUSES.has(statusVal as OrderStatus)) {
      cleanOverrides[id.toUpperCase()] = statusVal as OrderStatus;
    }
  }

  return {
    mutations: { version: 1, statusOverrides: cleanOverrides },
    corrupt: false,
  };
}

/**
 * Loads demo orders with timestamps computed relative to `nowMs`.
 * Only valid status mutations (e.g. Cancelled) are stored in localStorage,
 * so relative delivery dates never go stale across days.
 */
export function loadDemoOrders(
  storage?: StorageLike | null,
  nowMs: number = Date.now(),
): LoadOrdersResult {
  const seed = createSeedOrders(nowMs);
  const store = getBrowserStorage(storage);

  if (!store) {
    return {
      orders: seed,
      storageWarning: 'Browser localStorage is unavailable; showing fresh demo orders in memory.',
    };
  }

  let raw: string | null = null;
  try {
    raw = store.getItem(ORDERS_STORAGE_KEY);
  } catch {
    return {
      orders: seed,
      storageWarning: 'Could not read browser storage; showing fresh demo orders.',
    };
  }

  const { mutations, corrupt } = parseMutations(raw);
  if (corrupt) {
    return {
      orders: seed,
      storageWarning: 'Saved browser order state was invalid; restored fresh demo orders safely.',
    };
  }

  const merged = seed.map((order) => {
    const override = mutations.statusOverrides[order.orderId];
    if (!override) {
      return order;
    }
    return override === 'Cancelled'
      ? { ...order, status: override, deliveryEstimate: 'Cancelled', notes: 'Order cancelled.' }
      : { ...order, status: override };
  });

  return { orders: merged, storageWarning: null };
}

/**
 * Persists a local UI cancellation override without freezing relative delivery dates.
 */
export function saveDemoOrderStatus(
  orderId: string,
  status: OrderStatus,
  storage?: StorageLike | null,
  nowMs: number = Date.now(),
): SaveOrdersResult {
  const current = loadDemoOrders(storage, nowMs);
  const normalizedId = orderId.trim().toUpperCase();
  const nextOrders = current.orders.map((order) => {
    if (order.orderId !== normalizedId) {
      return order;
    }
    return status === 'Cancelled'
      ? { ...order, status, deliveryEstimate: 'Cancelled', notes: 'Order cancelled.' }
      : { ...order, status };
  });

  const store = getBrowserStorage(storage);
  if (!store) {
    return {
      ok: false,
      orders: nextOrders,
      storageWarning: 'Browser localStorage is unavailable; change applies in memory only.',
    };
  }

  let existingRaw: string | null = null;
  try {
    existingRaw = store.getItem(ORDERS_STORAGE_KEY);
  } catch {
    existingRaw = null;
  }
  const { mutations } = parseMutations(existingRaw);
  const nextMutations: StoredOrderMutations = {
    version: 1,
    statusOverrides: {
      ...mutations.statusOverrides,
      [normalizedId]: status,
    },
  };

  try {
    store.setItem(ORDERS_STORAGE_KEY, JSON.stringify(nextMutations));
    return { ok: true, orders: nextOrders, storageWarning: null };
  } catch {
    return {
      ok: false,
      orders: nextOrders,
      storageWarning:
        'Browser storage is full (quota exceeded); demo order update kept in memory only.',
    };
  }
}

export function resetDemoOrders(
  storage?: StorageLike | null,
  nowMs: number = Date.now(),
): SaveOrdersResult {
  const fresh = createSeedOrders(nowMs);
  const store = getBrowserStorage(storage);

  if (!store) {
    return {
      ok: false,
      orders: fresh,
      storageWarning: 'Browser localStorage is unavailable; reset applied in memory.',
    };
  }

  try {
    store.removeItem(ORDERS_STORAGE_KEY);
    return { ok: true, orders: fresh, storageWarning: null };
  } catch {
    return {
      ok: false,
      orders: fresh,
      storageWarning: 'Could not clear browser storage; reset applied in memory.',
    };
  }
}
