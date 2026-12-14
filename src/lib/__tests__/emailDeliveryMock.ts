// A tiny in-memory stand-in for the Mongo collection used by
// emailDelivery.ts's tests, exercising the same atomicity properties the
// real driver provides for a single document: insertOne fails on a
// duplicate _id, findOneAndUpdate only affects a document if every field
// in the filter currently matches (including $lte/$gte/$lt/$in/$ne and a
// top-level $or of such clauses), and find().sort().limit().toArray()
// mirrors a real cursor closely enough for the sweep-ordering tests.
import type { EmailDeliveryCollection, EmailDeliveryCursor, EmailDeliveryRecord } from "@/lib/emailDelivery";

type AnyRecord = Record<string, unknown>;

function compareValue(a: unknown, b: unknown): number {
  const av = a instanceof Date ? a.getTime() : a;
  const bv = b instanceof Date ? b.getTime() : b;
  if (av === bv) return 0;
  if (av === null || av === undefined) return -1;
  if (bv === null || bv === undefined) return 1;
  return av < bv ? -1 : 1;
}

// Each operator in a condition object is an independent constraint — a
// real Mongo filter like `{ $lte: now, $ne: null }` requires ALL of them to
// hold, not just whichever is checked first.
//
// $lte/$gte/$lt deliberately do NOT special-case a null value: they fall
// through to compareValue, whose null-handling (null sorts before any
// other value) mirrors MongoDB's own BSON type comparison order, where
// Null sorts below Date/Number. This matters here specifically because
// findDueAutomaticDeliveries and claimDeliveryAutomatic's failed-delivery
// branch pair `nextAttemptAt: { $lte: now }` with an explicit
// `$ne: null` — if this mock instead treated null as automatically
// failing $lte (as it used to), the regression tests proving that $ne:
// null guard is load-bearing would pass even if that guard were removed
// by accident, since the mock would mask the exact real-Mongo behavior
// the guard exists to defend against.
function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition !== null && typeof condition === "object" && !(condition instanceof Date) && !Array.isArray(condition)) {
    const cond = condition as AnyRecord;
    return Object.entries(cond).every(([op, operand]) => {
      switch (op) {
        case "$lte":
          return compareValue(value, operand) <= 0;
        case "$gte":
          return compareValue(value, operand) >= 0;
        case "$lt":
          return compareValue(value, operand) < 0;
        case "$in":
          return (operand as unknown[]).includes(value);
        case "$ne":
          return value !== operand;
        default:
          return false;
      }
    });
  }
  return value === condition;
}

function matches(doc: AnyRecord, filter: AnyRecord): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return (condition as AnyRecord[]).some((sub) => matches(doc, sub));
    }
    return matchesCondition(doc[key], condition);
  });
}

function applyUpdate(doc: AnyRecord, update: AnyRecord): AnyRecord {
  let next = { ...doc };
  if (update.$set) next = { ...next, ...(update.$set as AnyRecord) };
  if (update.$inc) {
    for (const [key, amount] of Object.entries(update.$inc as AnyRecord)) {
      next[key] = ((next[key] as number) ?? 0) + (amount as number);
    }
  }
  return next;
}

class MockCursor implements EmailDeliveryCursor {
  private docs: EmailDeliveryRecord[];
  private sortSpec: Record<string, 1 | -1> | null = null;
  private limitN: number | null = null;

  constructor(docs: EmailDeliveryRecord[]) {
    this.docs = docs;
  }

  sort(spec: Record<string, 1 | -1>): EmailDeliveryCursor {
    this.sortSpec = spec;
    return this;
  }

  limit(n: number): EmailDeliveryCursor {
    this.limitN = n;
    return this;
  }

  async toArray(): Promise<EmailDeliveryRecord[]> {
    let result = [...this.docs];
    if (this.sortSpec) {
      const spec = this.sortSpec;
      result.sort((a, b) => {
        for (const [key, dir] of Object.entries(spec)) {
          const cmp = compareValue((a as AnyRecord)[key], (b as AnyRecord)[key]);
          if (cmp !== 0) return dir === 1 ? cmp : -cmp;
        }
        return 0;
      });
    }
    if (this.limitN != null) result = result.slice(0, this.limitN);
    return result.map((d) => ({ ...d }));
  }
}

export function createMockDeliveryCollection(): EmailDeliveryCollection & { dump(): EmailDeliveryRecord[] } {
  const store = new Map<string, EmailDeliveryRecord>();

  return {
    async insertOne(doc) {
      if (store.has(doc._id)) throw { code: 11000 };
      store.set(doc._id, { ...doc });
      return { acknowledged: true };
    },
    async findOne(filter) {
      for (const doc of store.values()) {
        if (matches(doc as unknown as AnyRecord, filter)) return { ...doc };
      }
      return null;
    },
    async findOneAndUpdate(filter, update) {
      for (const doc of store.values()) {
        if (matches(doc as unknown as AnyRecord, filter)) {
          const updated = applyUpdate(doc as unknown as AnyRecord, update) as unknown as EmailDeliveryRecord;
          store.set(updated._id, updated);
          return { ...updated };
        }
      }
      return null;
    },
    find(filter) {
      const docs = [...store.values()].filter((doc) => matches(doc as unknown as AnyRecord, filter));
      return new MockCursor(docs);
    },
    dump() {
      return [...store.values()].map((d) => ({ ...d }));
    },
  };
}
