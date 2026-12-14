import type { Db } from "mongodb";

// Database-backed delivery tracking for order-confirmation emails. This
// module intentionally mirrors the lease/claim pattern already established
// by src/lib/stripeEvents.ts (insert-with-duplicate-key-catch for a fresh
// claim, atomic findOneAndUpdate for a stale-lease reclaim, every mutating
// write fenced by the caller's own leaseOwner so a worker that lost its
// lease can never clobber a newer one's state) — adapted here for a second,
// independent concern: distinguishing *automatic* (scheduled) attempts from
// *manual* (admin-initiated) ones, which must never be confused with each
// other even when they're recovering from the exact same kind of crash.
//
// This file implements only the data layer (Stage 1 of the approved
// architecture): the state machine, its invariants, and the indexes its
// queries depend on. It never calls Resend and is never imported by
// anything that sends an email yet — src/lib/email.ts (not created in this
// stage) is where that will live.

export const DELIVERIES_COLLECTION = "orderEmailDeliveries";

export const MAX_ATTEMPTS = 7;
export const DEFAULT_LEASE_MS = 60_000;

// Resend's documented idempotency-key retention is ~24h. This margin is
// kept comfortably inside that window so a decision to treat a send as
// ambiguous (rather than safely retry it) is made before the key could
// have already expired out from under us.
export const AMBIGUITY_SAFETY_MARGIN_MS = 20 * 60 * 60 * 1000;

export const SWEEP_BATCH_SIZE = 50;

export type EmailType = "order_confirmation" | "paid_confirmation";
export type DeliveryStatus = "pending" | "sending" | "sent" | "failed" | "ambiguous";
export type AttemptKind = "automatic" | "manual" | null;

export type ManualRetryOutcome = "sent" | "failed" | "interrupted";

export type ManualRetryHistoryEntry = {
  at: Date;
  adminId: string;
  outcome: ManualRetryOutcome;
  error?: string;
};

// The stable _id (`${emailType}/${orderId}`) is itself the Resend
// idempotency key's basis (see src/lib/email.ts, not yet implemented) —
// never suffixed with an attempt number, so every retry of the same
// delivery — automatic, manual, or a crash-recovery reclaim — reuses
// exactly the same key and benefits from Resend's own dedup.
export type EmailDeliveryRecord = {
  _id: string;
  emailType: EmailType;
  orderId: string;
  status: DeliveryStatus;
  // Automatic-attempt counter only. Never incremented or reset by a
  // manual claim — see claimDeliveryManual.
  attempts: number;
  // Manual-attempt counter only. Never incremented by an automatic claim.
  manualRetryCount: number;
  manualRetryHistory: ManualRetryHistoryEntry[];
  // Set once, on the very first attempt of any kind, and never moved
  // again. The Resend 24h idempotency-retention clock runs from this
  // moment, not from the most recent attempt.
  firstAttemptAt: Date | null;
  // Drives both automatic-sweep eligibility and its sort order. Cleared
  // (null) whenever a row is not automatically retryable right now:
  // terminal (sent/ambiguous/exhausted-failed) or deliberately taken out
  // of the automatic sweep by a manual failure, regardless of attempts.
  nextAttemptAt: Date | null;
  createdAt: Date;
  sentAt: Date | null;
  lastError: string | null;
  resendMessageId: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  // Which kind of attempt currently holds the lease (meaningful only
  // while status === "sending"). This is the field that prevents an
  // expired manual lease from ever being silently reclaimed as an
  // automatic attempt, and vice versa.
  currentAttemptKind: AttemptKind;
  // The admin who holds (or, for an interrupted attempt, held) the
  // current manual lease. Always null for an automatic attempt.
  currentAttemptAdminId: string | null;
};

// The minimal surface this module needs from a Mongo collection, kept
// narrow and structurally compatible with the real driver's
// Collection<EmailDeliveryRecord> so tests can supply a plain in-memory
// mock instead — see src/lib/stripeEvents.ts for the same convention.
export interface EmailDeliveryCursor {
  sort(spec: Record<string, 1 | -1>): EmailDeliveryCursor;
  limit(n: number): EmailDeliveryCursor;
  toArray(): Promise<EmailDeliveryRecord[]>;
}

export interface EmailDeliveryCollection {
  insertOne(doc: EmailDeliveryRecord): Promise<unknown>;
  findOne(filter: Record<string, unknown>): Promise<EmailDeliveryRecord | null>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: { returnDocument: "after" }
  ): Promise<EmailDeliveryRecord | null>;
  find(filter: Record<string, unknown>): EmailDeliveryCursor;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: number } | null)?.code === 11000;
}

export function deliveryId(emailType: EmailType, orderId: string): string {
  return `${emailType}/${orderId}`;
}

// Exponential-ish backoff, capped at 24h — since the automatic sweep's own
// backstop (the daily reconciliation cron) runs at most once a day anyway,
// anything beyond a day of backoff would only ever matter for intra-day
// fairness between a freshly-failed row and the rest of the queue.
function backoffMs(attemptsAfterThisFailure: number): number {
  const hours = Math.min(2 ** attemptsAfterThisFailure, 24);
  return hours * 60 * 60 * 1000;
}

// Idempotent: calling this for an order/emailType pair that already has a
// row is a safe no-op that returns the existing row, never a duplicate.
// This is the property the (Stage 2) order-creation flow and the
// (Stage 2) reconciliation scan both depend on to be safely callable from
// multiple places, and safely re-callable after a crash.
export async function ensurePendingDelivery(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string
): Promise<EmailDeliveryRecord> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const fresh: EmailDeliveryRecord = {
    _id,
    emailType,
    orderId,
    status: "pending",
    attempts: 0,
    manualRetryCount: 0,
    manualRetryHistory: [],
    firstAttemptAt: null,
    nextAttemptAt: now,
    createdAt: now,
    sentAt: null,
    lastError: null,
    resendMessageId: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    currentAttemptKind: null,
    currentAttemptAdminId: null,
  };

  try {
    await collection.insertOne(fresh);
    return fresh;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  const existing = await collection.findOne({ _id });
  if (existing) return existing;

  // Vanished between the failed insert and this read (shouldn't normally
  // happen — nothing in this design deletes rows — but mirrors the same
  // defensive retry stripeEvents.ts uses for the analogous case).
  try {
    await collection.insertOne(fresh);
    return fresh;
  } catch (err2) {
    if (!isDuplicateKeyError(err2)) throw err2;
    const retry = await collection.findOne({ _id });
    if (retry) return retry;
    throw err2;
  }
}

export type ClaimOutcome =
  | { claimed: true; record: EmailDeliveryRecord }
  | {
      claimed: false;
      reason: "not_eligible" | "leased" | "confirmation_required";
    };

// Automatic claim: matches a fresh "pending" row, a "failed" row whose
// backoff (nextAttemptAt) has elapsed and whose automatic-attempt count is
// still under the cap, or an expired "sending" lease — but ONLY if that
// lease was itself tagged "automatic". An expired *manual* lease is
// invisible to this filter by construction: it can never be reclaimed as
// an automatic attempt, regardless of how long it's been abandoned.
export async function claimDeliveryAutomatic(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string,
  leaseMs: number = DEFAULT_LEASE_MS
): Promise<ClaimOutcome> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const existing = await collection.findOne({ _id });
  const firstAttemptAt = existing?.firstAttemptAt ?? now;

  const result = await collection.findOneAndUpdate(
    {
      _id,
      $or: [
        { status: "pending" },
        {
          status: "sending",
          currentAttemptKind: "automatic",
          attempts: { $lt: MAX_ATTEMPTS },
          leaseExpiresAt: { $lte: now },
        },
        {
          status: "failed",
          attempts: { $lt: MAX_ATTEMPTS },
          // $ne: null defends against MongoDB's BSON type comparison
          // order, where Null sorts below Date — without this, a
          // manually-failed row (nextAttemptAt deliberately set to null by
          // markManualRetryFailed, to keep it out of the automatic sweep)
          // could otherwise satisfy $lte: now and be reclaimed here.
          nextAttemptAt: { $lte: now, $ne: null },
        },
      ],
    },
    {
      $set: {
        status: "sending",
        leaseOwner: ownerToken,
        leaseExpiresAt: new Date(now.getTime() + leaseMs),
        currentAttemptKind: "automatic",
        currentAttemptAdminId: null,
        firstAttemptAt,
      },
      $inc: { attempts: 1 },
    },
    { returnDocument: "after" }
  );
  if (!result) return { claimed: false, reason: "not_eligible" };
  return { claimed: true, record: result };
}

// A "sending" row whose automatic attempts are already exhausted
// (attempts >= MAX_ATTEMPTS) can never be reclaimed by claimDeliveryAutomatic
// (its filter explicitly requires attempts < MAX_ATTEMPTS) — so if its
// lease is abandoned (crash on the 7th attempt), nothing above would ever
// resolve it. This closes that gap by transitioning it straight to the
// terminal "failed" state instead of trying again, making it visible for
// manual recovery rather than stuck "sending" forever.
export async function reapExhaustedAutomaticLease(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const result = await collection.findOneAndUpdate(
    {
      _id,
      status: "sending",
      currentAttemptKind: "automatic",
      attempts: { $gte: MAX_ATTEMPTS },
      leaseExpiresAt: { $lte: now },
    },
    {
      $set: {
        status: "failed",
        lastError: "Automatic attempt limit reached while a lease was abandoned.",
        nextAttemptAt: null,
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// Manual claim: eligible for a "failed" row (any attempts count —
// deliberately ignores MAX_ATTEMPTS, since that cap only governs automatic
// retries), a confirmed "ambiguous" row, or an expired lease that was
// itself tagged "manual" (crash recovery of an abandoned manual attempt).
// The 24h/20h ambiguity safety margin is re-evaluated on every call,
// including a reclaim — not only the first manual attempt — because
// firstAttemptAt never moves, so the risk it protects against only grows
// with time, never resets just because a human tried again.
export async function claimDeliveryManual(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string,
  adminId: string,
  options: { confirmed?: boolean } = {},
  leaseMs: number = DEFAULT_LEASE_MS
): Promise<ClaimOutcome> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const existing = await collection.findOne({ _id });
  if (!existing) return { claimed: false, reason: "not_eligible" };

  const isReclaimingExpiredManualLease =
    existing.status === "sending" &&
    existing.currentAttemptKind === "manual" &&
    existing.leaseExpiresAt != null &&
    existing.leaseExpiresAt.getTime() <= now.getTime();

  const eligible = existing.status === "failed" || existing.status === "ambiguous" || isReclaimingExpiredManualLease;
  if (!eligible) return { claimed: false, reason: "not_eligible" };

  const firstAttemptAt = existing.firstAttemptAt ?? now;
  const pastSafetyMargin =
    existing.firstAttemptAt != null && now.getTime() - existing.firstAttemptAt.getTime() > AMBIGUITY_SAFETY_MARGIN_MS;

  // Already-ambiguous rows always need confirmation, regardless of age.
  // A "failed" (or abandoned-manual-"sending") row that has newly crossed
  // the safety margin is flagged here too, and flipped to "ambiguous" so
  // its stored status honestly reflects that a human must look — not left
  // silently mislabeled "failed" while being rejected in memory only.
  if (existing.status === "ambiguous" && !options.confirmed) {
    return { claimed: false, reason: "confirmation_required" };
  }
  if (pastSafetyMargin && existing.status !== "ambiguous") {
    if (!options.confirmed) {
      if (existing.status === "failed") {
        await markAmbiguous(collection, emailType, orderId);
      }
      return { claimed: false, reason: "confirmation_required" };
    }
  }

  const filter: Record<string, unknown> = isReclaimingExpiredManualLease
    ? {
        _id,
        status: "sending",
        currentAttemptKind: "manual",
        leaseOwner: existing.leaseOwner,
        leaseExpiresAt: { $lte: now },
      }
    : {
        _id,
        status: existing.status, // "failed" or "ambiguous", already validated above
      };

  const setFields: Record<string, unknown> = {
    status: "sending",
    leaseOwner: ownerToken,
    leaseExpiresAt: new Date(now.getTime() + leaseMs),
    currentAttemptKind: "manual",
    currentAttemptAdminId: adminId,
    firstAttemptAt,
  };

  // Record the INTERRUPTED attempt under its original admin's id, before
  // overwriting currentAttemptAdminId with the recovering admin's id —
  // both changes happen in this one atomic write, so there is no window
  // where a concurrent reclaim could see a half-updated record.
  if (isReclaimingExpiredManualLease) {
    setFields.manualRetryHistory = [
      ...existing.manualRetryHistory,
      {
        at: now,
        adminId: existing.currentAttemptAdminId ?? "unknown",
        outcome: "interrupted" as const,
      },
    ];
  }

  const result = await collection.findOneAndUpdate(filter, { $set: setFields, $inc: { manualRetryCount: 1 } }, {
    returnDocument: "after",
  });
  if (!result) return { claimed: false, reason: "leased" };
  return { claimed: true, record: result };
}

// Resolves a held lease (automatic or manual) as a successful send. Fenced
// by leaseOwner, same as every other mutating write here.
export async function markSent(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string,
  resendMessageId: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const existing = await collection.findOne({ _id, leaseOwner: ownerToken, status: "sending" });
  if (!existing) return false;

  const manualRetryHistory =
    existing.currentAttemptKind === "manual"
      ? [
          ...existing.manualRetryHistory,
          { at: now, adminId: existing.currentAttemptAdminId ?? "unknown", outcome: "sent" as const },
        ]
      : existing.manualRetryHistory;

  const result = await collection.findOneAndUpdate(
    { _id, leaseOwner: ownerToken, status: "sending" },
    {
      $set: {
        status: "sent",
        sentAt: now,
        resendMessageId,
        lastError: null,
        nextAttemptAt: null,
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        manualRetryHistory,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// Resolves a held *automatic* lease directly to "ambiguous" in a single
// atomic, lease-fenced update — for an uncertain send outcome (e.g. a
// timeout where Resend's acceptance can't be determined) where the
// delivery must never pass through an intermediate released state. Going
// through markFailed first (which clears the lease) and then markAmbiguous
// (which only matches a terminal "failed" row) would open a window, after
// the lease is released but before the "ambiguous" write lands, in which
// another worker could reclaim and resend the same delivery. This function
// closes that window: the filter requires the exact delivery identity,
// status "sending", leaseOwner === ownerToken, AND currentAttemptKind ===
// "automatic" all at once.
//
// Contract: this function is for automatic attempts ONLY — deliberately
// scoped to match its one current production call site (src/lib/email.ts's
// attemptDelivery, which always claims via claimDeliveryAutomatic). Unlike
// markSent/markManualRetryFailed, it never appends a manualRetryHistory
// entry, so it must never be used to resolve a *manual* attempt — doing so
// would silently drop that attempt's audit trail. The currentAttemptKind
// filter below enforces this at the data layer: a manual lease (or no
// lease at all) can never satisfy it, so a worker that has lost its lease
// (expired and reclaimed by someone else, automatically OR manually) also
// can never succeed here. If a future manual-retry send path needs the
// same "uncertain outcome" handling, implement a separate, equivalent
// function with its own manualRetryHistory append — do not relax this
// filter to accept "manual" without also fixing that gap.
export async function markAmbiguousFromLease(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const result = await collection.findOneAndUpdate(
    { _id, leaseOwner: ownerToken, status: "sending", currentAttemptKind: "automatic" },
    {
      $set: {
        status: "ambiguous",
        // Never auto-retried from here — only a deliberate manual claim
        // (claimDeliveryManual) can move an "ambiguous" row forward.
        nextAttemptAt: null,
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// Resolves a held *automatic* lease as a failure. Only matches a row whose
// active attempt is tagged "automatic" — a manual failure goes through
// markManualRetryFailed instead, which has different nextAttemptAt and
// attempts-counter semantics.
export async function markFailed(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string,
  error: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const existing = await collection.findOne({
    _id,
    leaseOwner: ownerToken,
    status: "sending",
    currentAttemptKind: "automatic",
  });
  if (!existing) return false;

  const exhausted = existing.attempts >= MAX_ATTEMPTS;
  const result = await collection.findOneAndUpdate(
    { _id, leaseOwner: ownerToken, status: "sending", currentAttemptKind: "automatic" },
    {
      $set: {
        status: "failed",
        lastError: error,
        // Exhausted: clear nextAttemptAt — nothing left to schedule.
        // Not exhausted: schedule the next automatic attempt via backoff.
        nextAttemptAt: exhausted ? null : new Date(now.getTime() + backoffMs(existing.attempts)),
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// Resolves a held *manual* lease as a failure. attempts (the automatic
// counter) is never touched. nextAttemptAt is UNCONDITIONALLY cleared,
// regardless of how far below MAX_ATTEMPTS the automatic counter sits —
// this is what keeps a manually-failed row out of the automatic sweep
// until another deliberate manual action, exactly as approved.
export async function markManualRetryFailed(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string,
  ownerToken: string,
  error: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const now = new Date();
  const existing = await collection.findOne({
    _id,
    leaseOwner: ownerToken,
    status: "sending",
    currentAttemptKind: "manual",
  });
  if (!existing) return false;

  const manualRetryHistory = [
    ...existing.manualRetryHistory,
    { at: now, adminId: existing.currentAttemptAdminId ?? "unknown", outcome: "failed" as const, error },
  ];

  const result = await collection.findOneAndUpdate(
    { _id, leaseOwner: ownerToken, status: "sending", currentAttemptKind: "manual" },
    {
      $set: {
        status: "failed",
        lastError: error,
        nextAttemptAt: null,
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        manualRetryHistory,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// Explicitly transitions a terminal "failed" row to "ambiguous" once it's
// past the Resend idempotency-retention safety margin — called by
// claimDeliveryManual when it detects this, so the stored status honestly
// reflects "needs a human to check Resend before anything retries this",
// rather than leaving it silently mislabeled "failed" while being rejected
// only in memory. No lease fencing needed: only applies to a row with no
// active lease (a terminal status).
export async function markAmbiguous(
  collection: EmailDeliveryCollection,
  emailType: EmailType,
  orderId: string
): Promise<boolean> {
  const _id = deliveryId(emailType, orderId);
  const result = await collection.findOneAndUpdate(
    { _id, status: "failed" },
    {
      $set: {
        status: "ambiguous",
        nextAttemptAt: null,
        currentAttemptKind: null,
        currentAttemptAdminId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    },
    { returnDocument: "after" }
  );
  return result !== null;
}

// The automatic sweep's query: every row currently due for an automatic
// attempt (fresh pending, elapsed backoff on a failed row, or an expired
// *automatic* lease), ordered oldest-eligible-first with a fully
// deterministic tiebreak. See ensureEmailDeliveryIndexes below for the
// index this is designed to satisfy without a separate blocking sort.
export async function findDueAutomaticDeliveries(
  collection: EmailDeliveryCollection,
  limit: number = SWEEP_BATCH_SIZE
): Promise<EmailDeliveryRecord[]> {
  const now = new Date();
  return collection
    .find({
      status: { $in: ["pending", "sending", "failed"] },
      // $ne: null — see the matching comment in claimDeliveryAutomatic's
      // failed-delivery branch: without it, a manually-failed row (whose
      // nextAttemptAt is deliberately null) could satisfy $lte: now under
      // MongoDB's BSON null/Date comparison order and be swept up here.
      nextAttemptAt: { $lte: now, $ne: null },
      attempts: { $lt: MAX_ATTEMPTS },
    })
    .sort({ nextAttemptAt: 1, createdAt: 1, _id: 1 })
    .limit(limit)
    .toArray();
}

// Separately finds "sending" rows whose automatic attempts are already
// exhausted and whose lease has expired — the candidates for
// reapExhaustedAutomaticLease, intentionally excluded from
// findDueAutomaticDeliveries's own filter (attempts < MAX_ATTEMPTS).
export async function findExhaustedStuckAutomaticLeases(
  collection: EmailDeliveryCollection,
  limit: number = SWEEP_BATCH_SIZE
): Promise<EmailDeliveryRecord[]> {
  const now = new Date();
  return collection
    .find({
      status: "sending",
      currentAttemptKind: "automatic",
      attempts: { $gte: MAX_ATTEMPTS },
      leaseExpiresAt: { $lte: now },
    })
    .sort({ leaseExpiresAt: 1, _id: 1 })
    .limit(limit)
    .toArray();
}

// Index note on findDueAutomaticDeliveries's query shape: the filter's
// `status` condition is an $in over three values. An index that puts
// `status` first would let Mongo seek each status value's own bucket, but
// each bucket would only be internally sorted by the next key — producing
// three separately-ordered streams, not one globally-ordered result, which
// would force either a merge of those streams or an in-memory blocking
// sort to satisfy `sort({ nextAttemptAt: 1, createdAt: 1, _id: 1 })`.
//
// Leading the index with `nextAttemptAt` instead means the query's own
// range condition (`nextAttemptAt <= now`) walks the index in exactly the
// order the sort needs, with `createdAt` then `_id` breaking ties in the
// same walk — no separate sort stage required, by construction of the key
// order matching the sort spec exactly. `status` is placed last, purely as
// a residual filter over the (bounded, "currently due") scanned range —
// this is a genuine trade-off, not a free win: it cannot be used as an
// index seek once a range predicate (nextAttemptAt) precedes it in the key.
//
// Whether MongoDB's query planner actually avoids a blocking sort for this
// exact query/index pair must be confirmed with a real `.explain()` once
// Stage 1 runs against an actual database — this reasoning is not a
// substitute for that check, and no such check has been run in this stage
// (no live database access is in scope here).
export async function ensureEmailDeliveryIndexes(db: Db): Promise<void> {
  const deliveries = db.collection(DELIVERIES_COLLECTION);
  await deliveries.createIndex({ nextAttemptAt: 1, createdAt: 1, _id: 1, status: 1 }, { name: "sweep_due_order" });
}

// The two `orders` indexes agreed for the (Stage 2) reconciliation scan.
// Implemented here against the existing "orders" collection by its literal
// name, rather than by importing/modifying src/lib/ordersStore.ts — this
// stage only adds indexes and never reads or writes any order document, so
// it doesn't need (and per the stated scope boundary, shouldn't take) a
// dependency on that file. Ask before changing ordersStore.ts itself.
export async function ensureOrderReconciliationIndexes(db: Db): Promise<void> {
  const orders = db.collection("orders");
  await orders.createIndex({ paymentStatus: 1, id: 1 }, { name: "email_reconciliation_cursor" });
  await orders.createIndex({ paymentStatus: 1, createdAt: 1 }, { name: "email_reconciliation_recent" });
}

async function getDeliveriesCollection(): Promise<EmailDeliveryCollection> {
  const { getDb } = await import("@/lib/mongodb");
  const db = await getDb();
  return db.collection<EmailDeliveryRecord>(DELIVERIES_COLLECTION) as unknown as EmailDeliveryCollection;
}

// Thin production wrappers, following the same convention as
// stripeEvents.ts's claimStripeEvent/etc. Not called anywhere yet in this
// stage — no live database access occurs as a result of this file being
// imported.
export async function ensurePendingOrderDelivery(
  emailType: EmailType,
  orderId: string
): Promise<EmailDeliveryRecord> {
  return ensurePendingDelivery(await getDeliveriesCollection(), emailType, orderId);
}
