import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import {
  claimCheckpointLease,
  advanceOrResetCheckpoint,
  releaseCheckpointLease,
  ensureCheckpointExists,
  CHECKPOINT_ID,
  type CheckpointCollection,
  type ReconciliationCheckpoint,
} from "@/lib/reconciliationCheckpoint";

type AnyRecord = Record<string, unknown>;

function matches(doc: AnyRecord, filter: AnyRecord): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") {
      return (condition as AnyRecord[]).some((sub) => matches(doc, sub));
    }
    if (condition && typeof condition === "object" && "$lte" in (condition as object)) {
      const value = doc[key];
      if (value == null) return false;
      const bound = (condition as { $lte: Date }).$lte;
      return value instanceof Date && value.getTime() <= bound.getTime();
    }
    return doc[key] === condition;
  });
}

function createMockCheckpointCollection(): CheckpointCollection & { dump(): ReconciliationCheckpoint | undefined } {
  const store = new Map<string, ReconciliationCheckpoint>();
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
          const set = (update as { $set: Partial<ReconciliationCheckpoint> }).$set;
          const updated = { ...doc, ...set };
          store.set(doc._id, updated);
          return { ...updated };
        }
      }
      return null;
    },
    dump() {
      const doc = store.get(CHECKPOINT_ID);
      return doc ? { ...doc } : undefined;
    },
  };
}

describe("ensureCheckpointExists", () => {
  it("creates the singleton checkpoint on first call", async () => {
    const col = createMockCheckpointCollection();
    const checkpoint = await ensureCheckpointExists(col);
    expect(checkpoint._id).toBe(CHECKPOINT_ID);
    expect(checkpoint.lastScannedOrderId).toBeNull();
  });

  it("is idempotent", async () => {
    const col = createMockCheckpointCollection();
    await ensureCheckpointExists(col);
    const second = await ensureCheckpointExists(col);
    expect(second._id).toBe(CHECKPOINT_ID);
  });
});

describe("claimCheckpointLease — concurrency", () => {
  it("claims a fresh checkpoint", async () => {
    const col = createMockCheckpointCollection();
    const result = await claimCheckpointLease(col, "worker-a", 60_000);
    expect(result.claimed).toBe(true);
  });

  it("refuses a second worker while the lease is live", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", 60_000);
    const result = await claimCheckpointLease(col, "worker-b", 60_000);
    expect(result).toEqual({ claimed: false, reason: "leased" });
  });

  it("lets a worker reclaim the checkpoint once its lease has expired", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", -1);
    const result = await claimCheckpointLease(col, "worker-b", 60_000);
    expect(result.claimed).toBe(true);
  });

  it("fences advanceOrResetCheckpoint and releaseCheckpointLease by leaseOwner", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", -1);
    await claimCheckpointLease(col, "worker-b", 60_000); // reclaims

    const staleAdvance = await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: "ORDER-999",
      batchLength: 100,
      requestedBatchSize: 100,
    });
    expect(staleAdvance).toBe(false);

    const realAdvance = await advanceOrResetCheckpoint(col, "worker-b", {
      lastIdInBatch: "ORDER-999",
      batchLength: 100,
      requestedBatchSize: 100,
    });
    expect(realAdvance).toBe(true);
  });
});

describe("pagination boundary handling", () => {
  it("a full batch (length === requestedBatchSize) advances without resetting", async () => {
    const col = createMockCheckpointCollection();
    const claim = await claimCheckpointLease(col, "worker-a", 60_000);
    expect(claim.claimed).toBe(true);
    await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: "ORDER-100",
      batchLength: 100,
      requestedBatchSize: 100,
    });
    const checkpoint = col.dump();
    expect(checkpoint?.lastScannedOrderId).toBe("ORDER-100");
    expect(checkpoint?.cycleCompletedAt).toBeNull();
  });

  it("exactly 100 remaining: a full batch advances, then the following zero-result batch resets", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", 60_000);
    await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: "ORDER-100",
      batchLength: 100,
      requestedBatchSize: 100,
    });
    expect(col.dump()?.lastScannedOrderId).toBe("ORDER-100");
    expect(col.dump()?.cycleCompletedAt).toBeNull();

    // Next invocation: query for id > ORDER-100 returns nothing.
    await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: null,
      batchLength: 0,
      requestedBatchSize: 100,
    });
    const checkpoint = col.dump();
    expect(checkpoint?.lastScannedOrderId).toBeNull();
    expect(checkpoint?.cycleCompletedAt).not.toBeNull();
  });

  it("a partial batch (0 < length < requestedBatchSize) advances and resets in one step", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", 60_000);
    await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: "ORDER-137",
      batchLength: 37,
      requestedBatchSize: 100,
    });
    const checkpoint = col.dump();
    expect(checkpoint?.lastScannedOrderId).toBeNull();
    expect(checkpoint?.cycleCompletedAt).not.toBeNull();
  });

  it("a genuinely empty collection (zero-result on the very first batch) resets immediately", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", 60_000);
    await advanceOrResetCheckpoint(col, "worker-a", {
      lastIdInBatch: null,
      batchLength: 0,
      requestedBatchSize: 100,
    });
    const checkpoint = col.dump();
    expect(checkpoint?.lastScannedOrderId).toBeNull();
    expect(checkpoint?.cycleCompletedAt).not.toBeNull();
  });
});

describe("crash recovery mid-batch", () => {
  it("a crash before advancing leaves the checkpoint untouched, and a later reclaim safely redoes the same batch", async () => {
    const col = createMockCheckpointCollection();
    const firstClaim = await claimCheckpointLease(col, "worker-a", -1); // immediately-stale lease
    expect(firstClaim.claimed).toBe(true);
    // Simulate a crash: the worker never calls advanceOrResetCheckpoint.
    expect(col.dump()?.lastScannedOrderId).toBeNull();

    const reclaim = await claimCheckpointLease(col, "worker-b", 60_000);
    expect(reclaim.claimed).toBe(true);
    if (reclaim.claimed) {
      // Resumes from the same (unchanged) starting point as the crashed worker.
      expect(reclaim.checkpoint.lastScannedOrderId).toBeNull();
    }
    const ok = await advanceOrResetCheckpoint(col, "worker-b", {
      lastIdInBatch: "ORDER-050",
      batchLength: 50,
      requestedBatchSize: 100,
    });
    expect(ok).toBe(true);
  });
});

describe("releaseCheckpointLease", () => {
  it("makes the checkpoint immediately reclaimable", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", 60_000);
    await releaseCheckpointLease(col, "worker-a");
    const result = await claimCheckpointLease(col, "worker-b", 60_000);
    expect(result.claimed).toBe(true);
  });

  it("is a no-op for a worker that already lost the lease", async () => {
    const col = createMockCheckpointCollection();
    await claimCheckpointLease(col, "worker-a", -1);
    await claimCheckpointLease(col, "worker-b", 60_000); // reclaims
    const result = await releaseCheckpointLease(col, "worker-a");
    expect(result).toBe(false);
  });
});
