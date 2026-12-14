// Durable checkpoint for the (Stage 2) order-email reconciliation scan —
// the sweep that finds COD/bank/check orders missing their delivery record
// and backfills it. This file implements only the checkpoint's own
// state machine: claim/advance/reset/release. It never reads or writes an
// order document, and never calls ensurePendingDelivery itself — that
// wiring belongs to Stage 2.
//
// The checkpoint is a single document, keyed by a fixed id, mirroring the
// same lease-fencing convention as src/lib/stripeEvents.ts: every write
// that could race with another worker is scoped to the caller's own
// leaseOwner, so a worker that has lost its lease can never clobber a
// newer one's state.

const COLLECTION = "reconciliationState";
export const CHECKPOINT_ID = "orderConfirmationReconciliation";
export const CHECKPOINT_LEASE_MS = 5 * 60 * 1000;
export const RECONCILIATION_BATCH_SIZE = 100;

export type ReconciliationCheckpoint = {
  _id: string;
  lastScannedOrderId: string | null;
  cycleStartedAt: Date;
  cycleCompletedAt: Date | null;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
};

// The minimal surface this module needs from a Mongo collection — see
// src/lib/stripeEvents.ts for the same convention and rationale.
export interface CheckpointCollection {
  insertOne(doc: ReconciliationCheckpoint): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<ReconciliationCheckpoint | null>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: { returnDocument: "after" }
  ): Promise<ReconciliationCheckpoint | null>;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

function freshCheckpoint(now: Date): ReconciliationCheckpoint {
  return {
    _id: CHECKPOINT_ID,
    lastScannedOrderId: null,
    cycleStartedAt: now,
    cycleCompletedAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
  };
}

// Idempotent: safe to call every time before claiming, whether or not the
// singleton document already exists.
export async function ensureCheckpointExists(collection: CheckpointCollection): Promise<ReconciliationCheckpoint> {
  const now = new Date();
  const fresh = freshCheckpoint(now);
  try {
    await collection.insertOne(fresh);
    return fresh;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
  const existing = await collection.findOne({ _id: CHECKPOINT_ID });
  if (existing) return existing;
  throw new Error("Reconciliation checkpoint vanished after a duplicate-key conflict.");
}

export type CheckpointClaimOutcome =
  | { claimed: true; checkpoint: ReconciliationCheckpoint }
  | { claimed: false; reason: "leased" };

// Claims the checkpoint lease, or reports that another worker currently
// holds a live one. Only the claimant may read lastScannedOrderId
// meaningfully or call advanceOrResetCheckpoint/releaseCheckpointLease —
// those writes are fenced by this same ownerToken.
export async function claimCheckpointLease(
  collection: CheckpointCollection,
  ownerToken: string,
  leaseMs: number = CHECKPOINT_LEASE_MS
): Promise<CheckpointClaimOutcome> {
  await ensureCheckpointExists(collection);
  const now = new Date();
  const result = await collection.findOneAndUpdate(
    {
      _id: CHECKPOINT_ID,
      $or: [{ leaseOwner: null }, { leaseExpiresAt: { $lte: now } }],
    },
    {
      $set: {
        leaseOwner: ownerToken,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
      },
    },
    { returnDocument: "after" }
  );
  if (!result) return { claimed: false, reason: "leased" };
  return { claimed: true, checkpoint: result };
}

// Called once the caller has fully and successfully processed every order
// in the batch it read starting strictly after the checkpoint's
// `lastScannedOrderId`. The checkpoint is only ever advanced or reset
// AFTER that full success — never before and never partway through — so a
// crash mid-batch leaves the checkpoint exactly where it was, and a later
// worker reclaiming the (by-then-expired) lease simply re-reads and
// reprocesses the identical batch. That reprocessing is safe only because
// the batch's own per-order work (ensurePendingDelivery, in Stage 2) is
// itself idempotent — this function has no idea what the batch did, it
// only records that it finished.
//
// `batchLength < requestedBatchSize` is the single, exact signal that
// nothing remains beyond (or at) the cursor: a query that asked for
// `requestedBatchSize` documents and got fewer back has, by definition,
// exhausted every matching document — true whether that shortfall is zero
// (the explicit "exactly N remained, already advanced past them, now
// confirmed done" case) or some smaller positive count (a batch that was
// always going to be the last one). Both cases reset the cursor to null
// for the next full cycle in the same atomic write; only a FULL batch
// (`batchLength === requestedBatchSize`) is ambiguous about whether more
// remain, and only advances without resetting.
export async function advanceOrResetCheckpoint(
  collection: CheckpointCollection,
  ownerToken: string,
  args: { lastIdInBatch: string | null; batchLength: number; requestedBatchSize: number }
): Promise<boolean> {
  const now = new Date();
  const { lastIdInBatch, batchLength, requestedBatchSize } = args;

  if (batchLength < requestedBatchSize) {
    const result = await collection.findOneAndUpdate(
      { _id: CHECKPOINT_ID, leaseOwner: ownerToken },
      {
        $set: {
          lastScannedOrderId: null,
          cycleCompletedAt: now,
          cycleStartedAt: now,
        },
      },
      { returnDocument: "after" }
    );
    return result !== null;
  }

  const result = await collection.findOneAndUpdate(
    { _id: CHECKPOINT_ID, leaseOwner: ownerToken },
    { $set: { lastScannedOrderId: lastIdInBatch } },
    { returnDocument: "after" }
  );
  return result !== null;
}

export async function releaseCheckpointLease(collection: CheckpointCollection, ownerToken: string): Promise<boolean> {
  const result = await collection.findOneAndUpdate(
    { _id: CHECKPOINT_ID, leaseOwner: ownerToken },
    { $set: { leaseOwner: null, leaseExpiresAt: null } },
    { returnDocument: "after" }
  );
  return result !== null;
}

async function getCheckpointCollection(): Promise<CheckpointCollection> {
  const { getDb } = await import("@/lib/mongodb");
  const db = await getDb();
  return db.collection<ReconciliationCheckpoint>(COLLECTION) as unknown as CheckpointCollection;
}

// Thin production wrapper, following the same convention as
// stripeEvents.ts. Not called anywhere yet in this stage.
export async function claimReconciliationCheckpointLease(
  ownerToken: string,
  leaseMs: number = CHECKPOINT_LEASE_MS
): Promise<CheckpointClaimOutcome> {
  return claimCheckpointLease(await getCheckpointCollection(), ownerToken, leaseMs);
}
