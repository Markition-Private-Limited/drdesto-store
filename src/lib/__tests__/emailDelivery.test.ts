import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/mongodb", () => ({ getDb: vi.fn() }));

import {
  ensurePendingDelivery,
  claimDeliveryAutomatic,
  claimDeliveryManual,
  markSent,
  markFailed,
  markManualRetryFailed,
  markAmbiguous,
  markAmbiguousFromLease,
  reapExhaustedAutomaticLease,
  findDueAutomaticDeliveries,
  findExhaustedStuckAutomaticLeases,
  deliveryId,
  MAX_ATTEMPTS,
  AMBIGUITY_SAFETY_MARGIN_MS,
} from "@/lib/emailDelivery";
import { createMockDeliveryCollection } from "./emailDeliveryMock";

const EMAIL_TYPE = "order_confirmation" as const;
const ORDER_ID = "DDS-TEST01";

describe("ensurePendingDelivery", () => {
  it("creates a fresh pending row", async () => {
    const col = createMockDeliveryCollection();
    const record = await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    expect(record.status).toBe("pending");
    expect(record._id).toBe(deliveryId(EMAIL_TYPE, ORDER_ID));
    expect(record.attempts).toBe(0);
    expect(record.manualRetryCount).toBe(0);
  });

  it("is idempotent: calling it again for the same order/type is a safe no-op", async () => {
    const col = createMockDeliveryCollection();
    const first = await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    const second = await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    expect(second.status).toBe("sending"); // returns the existing row, unchanged by the call
    expect(col.dump().length).toBe(1);
    expect(second._id).toBe(first._id);
  });
});

describe("claimDeliveryAutomatic", () => {
  it("claims a fresh pending row and increments attempts", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    const result = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    expect(result.claimed).toBe(true);
    if (result.claimed) {
      expect(result.record.attempts).toBe(1);
      expect(result.record.currentAttemptKind).toBe("automatic");
      expect(result.record.currentAttemptAdminId).toBeNull();
      expect(result.record.firstAttemptAt).not.toBeNull();
    }
  });

  it("refuses a concurrent claim while another worker's lease is live", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a", 60_000);
    const result = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-b", 60_000);
    expect(result.claimed).toBe(false);
  });

  it("reclaims its own expired automatic lease", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a", -1);
    const result = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-b", 60_000);
    expect(result.claimed).toBe(true);
    if (result.claimed) expect(result.record.attempts).toBe(2);
  });

  it("never reclaims an expired automatic lease that has already exhausted MAX_ATTEMPTS", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      {
        $set: {
          status: "sending",
          currentAttemptKind: "automatic",
          attempts: MAX_ATTEMPTS,
          leaseOwner: "owner-crashed",
          leaseExpiresAt: new Date(0), // already expired
        },
      },
      { returnDocument: "after" }
    );

    const result = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-new", 60_000);
    expect(result.claimed).toBe(false);

    const row = col.dump()[0];
    expect(row.status).toBe("sending"); // untouched — not reclaimed, not reaped by this call
    expect(row.attempts).toBe(MAX_ATTEMPTS); // not incremented past the cap
    expect(row.leaseOwner).toBe("owner-crashed"); // untouched
  });

  it("never reclaims an expired MANUAL lease as an automatic attempt", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    // Fail twice automatically so the row is "failed" and eligible for manual claim.
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "boom");
    await col.findOneAndUpdate({ _id: deliveryId(EMAIL_TYPE, ORDER_ID) }, { $set: { nextAttemptAt: new Date(0) } }, {
      returnDocument: "after",
    });
    const manualClaim = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    expect(manualClaim.claimed).toBe(true);
    // Expire the manual lease without resolving it.
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      { $set: { leaseExpiresAt: new Date(0) } },
      { returnDocument: "after" }
    );

    const automaticAttempt = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-c", 60_000);
    expect(automaticAttempt.claimed).toBe(false);
    const row = col.dump()[0];
    expect(row.currentAttemptKind).toBe("manual"); // untouched by the failed automatic attempt
    expect(row.attempts).toBe(1); // still just the one automatic attempt from before
  });
});

describe("markFailed / markSent — automatic path", () => {
  it("schedules a backoff-based retry when under the attempt cap", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    const ok = await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "smtp down");
    expect(ok).toBe(true);
    const row = col.dump()[0];
    expect(row.status).toBe("failed");
    expect(row.nextAttemptAt).not.toBeNull();
    expect(row.currentAttemptKind).toBeNull();
    expect(row.leaseOwner).toBeNull();
  });

  it("clears nextAttemptAt once automatic attempts are exhausted", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`);
      await markFailed(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`, "fail");
      if (i < MAX_ATTEMPTS - 1) {
        await col.findOneAndUpdate(
          { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
          { $set: { nextAttemptAt: new Date(0) } },
          { returnDocument: "after" }
        );
      }
    }
    const row = col.dump()[0];
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    expect(row.nextAttemptAt).toBeNull();

    const nextClaim = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-final");
    expect(nextClaim.claimed).toBe(false);
  });

  it("clears all four lease fields and nextAttemptAt on success", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markSent(col, EMAIL_TYPE, ORDER_ID, "owner-a", "resend_msg_1");
    const row = col.dump()[0];
    expect(row.status).toBe("sent");
    expect(row.nextAttemptAt).toBeNull();
    expect(row.currentAttemptKind).toBeNull();
    expect(row.currentAttemptAdminId).toBeNull();
    expect(row.leaseOwner).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
  });
});

describe("markAmbiguousFromLease", () => {
  it("atomically transitions the current worker's sending delivery directly to ambiguous", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");

    const ok = await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    expect(ok).toBe(true);

    const row = col.dump()[0];
    expect(row.status).toBe("ambiguous");
    expect(row.nextAttemptAt).toBeNull();
    expect(row.currentAttemptKind).toBeNull();
    expect(row.currentAttemptAdminId).toBeNull();
    expect(row.leaseOwner).toBeNull();
    expect(row.leaseExpiresAt).toBeNull();
  });

  it("never schedules an automatic retry after becoming ambiguous", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-a");

    const due = await findDueAutomaticDeliveries(col);
    expect(due).toHaveLength(0);

    // Not reclaimable automatically either — only a manual claim can move
    // an "ambiguous" row forward.
    const claim = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-b");
    expect(claim.claimed).toBe(false);
  });

  it("rejects when the caller's ownerToken no longer matches the stored lease owner", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");

    const ok = await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-wrong");
    expect(ok).toBe(false);

    const row = col.dump()[0];
    expect(row.status).toBe("sending");
    expect(row.leaseOwner).toBe("owner-a");
  });

  it("rejects when another worker has already reclaimed the delivery after the lease expired", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    // owner-a claims with an already-expired lease (negative ms), then
    // owner-b reclaims it before owner-a's uncertain outcome resolves.
    const claimA = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a", -1);
    expect(claimA.claimed).toBe(true);
    const claimB = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-b");
    expect(claimB.claimed).toBe(true);

    const ok = await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    expect(ok).toBe(false);

    const row = col.dump()[0];
    expect(row.leaseOwner).toBe("owner-b");
    expect(row.status).toBe("sending");
  });

  it("refuses to resolve a held MANUAL lease — wrong attempt kind — leaving it untouched", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-auto");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-auto", "smtp down");
    const manualClaim = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "owner-admin", "admin-1");
    expect(manualClaim.claimed).toBe(true);

    const ok = await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-admin");
    expect(ok).toBe(false);

    const row = col.dump()[0];
    expect(row.status).toBe("sending");
    expect(row.currentAttemptKind).toBe("manual");
    expect(row.leaseOwner).toBe("owner-admin");
    expect(row.manualRetryHistory).toHaveLength(0); // no audit entry was fabricated either
  });

  it("rejects a stale/expired lease that was reclaimed as MANUAL rather than automatic", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-auto");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-auto", "smtp down");
    // owner-admin-1 claims manually with an already-expired lease, then
    // owner-admin-2 reclaims it (crash-recovery of an abandoned manual
    // attempt) before owner-admin-1's outcome resolves.
    const claim1 = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "owner-admin-1", "admin-1", {}, -1);
    expect(claim1.claimed).toBe(true);
    const claim2 = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "owner-admin-2", "admin-2");
    expect(claim2.claimed).toBe(true);

    const ok = await markAmbiguousFromLease(col, EMAIL_TYPE, ORDER_ID, "owner-admin-1");
    expect(ok).toBe(false);

    const row = col.dump()[0];
    expect(row.leaseOwner).toBe("owner-admin-2");
    expect(row.currentAttemptKind).toBe("manual");
  });

  it("does not affect markFailed's existing definite-failure behavior", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    const ok = await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "smtp down");
    expect(ok).toBe(true);
    const row = col.dump()[0];
    expect(row.status).toBe("failed");
    expect(row.nextAttemptAt).not.toBeNull();
  });
});

describe("claimDeliveryManual / markManualRetryFailed", () => {
  async function makeFailedRow(col: ReturnType<typeof createMockDeliveryCollection>) {
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "boom");
  }

  it("manual claim increments manualRetryCount only, never attempts", async () => {
    const col = createMockDeliveryCollection();
    await makeFailedRow(col);
    const before = col.dump()[0];
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    expect(result.claimed).toBe(true);
    if (result.claimed) {
      expect(result.record.manualRetryCount).toBe(1);
      expect(result.record.attempts).toBe(before.attempts);
      expect(result.record.currentAttemptKind).toBe("manual");
      expect(result.record.currentAttemptAdminId).toBe("admin-1");
    }
  });

  it("a failed manual retry sets nextAttemptAt=null even when attempts is below MAX_ATTEMPTS", async () => {
    const col = createMockDeliveryCollection();
    await makeFailedRow(col); // attempts = 1, well below MAX_ATTEMPTS = 7
    await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    await markManualRetryFailed(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "still broken");

    const row = col.dump()[0];
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).toBeNull();
    expect(row.manualRetryHistory).toEqual([
      expect.objectContaining({ adminId: "admin-1", outcome: "failed" }),
    ]);

    // The automatic sweep must not pick this row up despite attempts < MAX_ATTEMPTS.
    const due = await findDueAutomaticDeliveries(col);
    expect(due.find((d) => d._id === row._id)).toBeUndefined();
  });

  it("manual failure never mutates the automatic attempts counter", async () => {
    const col = createMockDeliveryCollection();
    await makeFailedRow(col);
    const before = col.dump()[0].attempts;
    await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    await markManualRetryFailed(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "nope");
    expect(col.dump()[0].attempts).toBe(before);
  });

  it("MAX_ATTEMPTS exhaustion doesn't block a manual retry", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`);
      await markFailed(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`, "fail");
      await col.findOneAndUpdate(
        { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
        { $set: { nextAttemptAt: new Date(0) } },
        { returnDocument: "after" }
      );
    }
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    expect(result.claimed).toBe(true);
  });
});

describe("ambiguity-window enforcement", () => {
  async function makeOldFailedRow(col: ReturnType<typeof createMockDeliveryCollection>, ageMs: number) {
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "boom");
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      { $set: { firstAttemptAt: new Date(Date.now() - ageMs), nextAttemptAt: new Date(0) } },
      { returnDocument: "after" }
    );
  }

  it("allows a manual retry within the safety margin without confirmation", async () => {
    const col = createMockDeliveryCollection();
    await makeOldFailedRow(col, AMBIGUITY_SAFETY_MARGIN_MS - 60_000);
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    expect(result.claimed).toBe(true);
  });

  it("requires confirmation past the safety margin and marks the row ambiguous", async () => {
    const col = createMockDeliveryCollection();
    await makeOldFailedRow(col, AMBIGUITY_SAFETY_MARGIN_MS + 60_000);
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1");
    expect(result).toEqual({ claimed: false, reason: "confirmation_required" });
    expect(col.dump()[0].status).toBe("ambiguous");

    const confirmed = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1", {
      confirmed: true,
    });
    expect(confirmed.claimed).toBe(true);
  });

  it("never lets an ambiguous row be auto-retried by the automatic sweep", async () => {
    const col = createMockDeliveryCollection();
    await makeOldFailedRow(col, AMBIGUITY_SAFETY_MARGIN_MS + 60_000);
    await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease", "admin-1"); // flips to ambiguous
    const due = await findDueAutomaticDeliveries(col);
    expect(due.length).toBe(0);
  });

  it("re-evaluates the margin on a reclaim of an expired manual lease, not only the first attempt", async () => {
    const col = createMockDeliveryCollection();
    await makeOldFailedRow(col, AMBIGUITY_SAFETY_MARGIN_MS - 60_000);
    const first = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-1", "admin-1");
    expect(first.claimed).toBe(true);
    // Expire the lease without resolving, and age firstAttemptAt past the margin.
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      {
        $set: {
          leaseExpiresAt: new Date(0),
          firstAttemptAt: new Date(Date.now() - (AMBIGUITY_SAFETY_MARGIN_MS + 60_000)),
        },
      },
      { returnDocument: "after" }
    );
    const reclaim = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-2", "admin-2");
    expect(reclaim.claimed).toBe(false);
  });
});

describe("crashed manual attempt recovery", () => {
  async function makeAbandonedManualLease(col: ReturnType<typeof createMockDeliveryCollection>) {
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "boom");
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      { $set: { nextAttemptAt: new Date(0) } },
      { returnDocument: "after" }
    );
    await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-1", "admin-1");
    // Simulate a crash: expire the lease without ever resolving it.
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      { $set: { leaseExpiresAt: new Date(0) } },
      { returnDocument: "after" }
    );
  }

  it("records the ORIGINAL admin on the interrupted entry, then attributes the new attempt to the recovering admin", async () => {
    const col = createMockDeliveryCollection();
    await makeAbandonedManualLease(col);
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-2", "admin-2");
    expect(result.claimed).toBe(true);
    if (result.claimed) {
      expect(result.record.currentAttemptAdminId).toBe("admin-2");
      expect(result.record.manualRetryHistory).toEqual([
        expect.objectContaining({ adminId: "admin-1", outcome: "interrupted" }),
      ]);
      expect(result.record.manualRetryCount).toBe(2);
    }
  });

  it("only one of two concurrent reclaim attempts on the same abandoned manual lease succeeds", async () => {
    const col = createMockDeliveryCollection();
    await makeAbandonedManualLease(col);
    const [a, b] = await Promise.all([
      claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-2", "admin-2"),
      claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-3", "admin-3"),
    ]);
    const claimedCount = [a, b].filter((r) => r.claimed).length;
    expect(claimedCount).toBe(1);
    // Exactly one "interrupted" entry is appended, never duplicated by the loser.
    const history = col.dump()[0].manualRetryHistory.filter((h) => h.outcome === "interrupted");
    expect(history.length).toBe(1);
  });

  it("the Resend idempotency key used by the recovered retry is unchanged (stable by _id)", async () => {
    const col = createMockDeliveryCollection();
    await makeAbandonedManualLease(col);
    const result = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "admin-lease-2", "admin-2");
    expect(result.claimed).toBe(true);
    if (result.claimed) {
      // The stable key is derived from _id, which never changes across any
      // attempt — automatic, manual, or a crash-recovered reclaim.
      expect(result.record._id).toBe(deliveryId(EMAIL_TYPE, ORDER_ID));
    }
  });
});

describe("reapExhaustedAutomaticLease", () => {
  it("transitions a stuck, exhausted automatic lease straight to failed", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`);
      await markFailed(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`, "fail");
      await col.findOneAndUpdate(
        { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
        { $set: { nextAttemptAt: new Date(0) } },
        { returnDocument: "after" }
      );
    }
    // 7th (final) attempt — claim it, then crash before resolving.
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-final", -1);
    expect(col.dump()[0].attempts).toBe(MAX_ATTEMPTS);

    const found = await findExhaustedStuckAutomaticLeases(col);
    expect(found.length).toBe(1);

    const reaped = await reapExhaustedAutomaticLease(col, EMAIL_TYPE, ORDER_ID);
    expect(reaped).toBe(true);
    const row = col.dump()[0];
    expect(row.status).toBe("failed");
    expect(row.nextAttemptAt).toBeNull();
    expect(row.leaseOwner).toBeNull();
  });
});

describe("manually-failed rows (nextAttemptAt: null) are excluded from automatic retry", () => {
  async function makeManuallyFailedRow(col: ReturnType<typeof createMockDeliveryCollection>) {
    // A manual claim only accepts a "failed" (or "ambiguous") row — get
    // there first via a normal automatic failure, then have an admin claim
    // and fail it manually.
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-auto-1");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-auto-1", "smtp down");

    const claim = await claimDeliveryManual(col, EMAIL_TYPE, ORDER_ID, "owner-admin", "admin-1");
    if (!claim.claimed) throw new Error("test setup: expected the manual claim to succeed");
    await markManualRetryFailed(col, EMAIL_TYPE, ORDER_ID, "owner-admin", "admin says no");
  }

  it("findDueAutomaticDeliveries never returns a manually-failed row", async () => {
    const col = createMockDeliveryCollection();
    await makeManuallyFailedRow(col);

    const row = col.dump()[0];
    expect(row.status).toBe("failed");
    expect(row.nextAttemptAt).toBeNull();
    expect(row.attempts).toBe(1); // untouched by the manual failure itself

    const due = await findDueAutomaticDeliveries(col);
    expect(due).toHaveLength(0);
  });

  it("claimDeliveryAutomatic refuses to claim a manually-failed row, leaving it unchanged", async () => {
    const col = createMockDeliveryCollection();
    await makeManuallyFailedRow(col);
    const before = col.dump()[0];

    const claim = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-auto");
    expect(claim.claimed).toBe(false);

    const after = col.dump()[0];
    expect(after.status).toBe(before.status);
    expect(after.attempts).toBe(before.attempts);
    expect(after.nextAttemptAt).toBeNull();
    expect(after.leaseOwner).toBeNull();
  });

  it("a normal (automatically) failed row with a non-null, elapsed nextAttemptAt remains eligible", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-a");
    await markFailed(col, EMAIL_TYPE, ORDER_ID, "owner-a", "smtp down");
    // Force the backoff to have already elapsed, as other tests in this
    // file do, so it's due right now.
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
      { $set: { nextAttemptAt: new Date(0) } },
      { returnDocument: "after" }
    );

    const due = await findDueAutomaticDeliveries(col);
    expect(due).toHaveLength(1);
    expect(due[0]._id).toBe(deliveryId(EMAIL_TYPE, ORDER_ID));

    const claim = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-b");
    expect(claim.claimed).toBe(true);
  });

  it("existing seven-attempt exhaustion behavior is unaffected by the $ne: null guard", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`);
      await markFailed(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`, "fail");
      if (i < MAX_ATTEMPTS - 1) {
        await col.findOneAndUpdate(
          { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
          { $set: { nextAttemptAt: new Date(0) } },
          { returnDocument: "after" }
        );
      }
    }
    const row = col.dump()[0];
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    expect(row.nextAttemptAt).toBeNull(); // cleared on exhaustion, same as before this change

    const due = await findDueAutomaticDeliveries(col);
    expect(due).toHaveLength(0);

    const claim = await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, "owner-final");
    expect(claim.claimed).toBe(false);
  });
});

describe("fair automatic sweep ordering", () => {
  it("is deterministic: nextAttemptAt, then createdAt, then _id — no ties even when the first two match", async () => {
    const col = createMockDeliveryCollection();
    const sharedNextAttemptAt = new Date(Date.now() - 1000);
    const sharedCreatedAt = new Date(Date.now() - 5000);
    for (const id of ["c", "a", "b"]) {
      await ensurePendingDelivery(col, EMAIL_TYPE, `ORDER-${id}`);
      await col.findOneAndUpdate(
        { _id: deliveryId(EMAIL_TYPE, `ORDER-${id}`) },
        { $set: { nextAttemptAt: sharedNextAttemptAt, createdAt: sharedCreatedAt } },
        { returnDocument: "after" }
      );
    }
    const due = await findDueAutomaticDeliveries(col);
    expect(due.map((d) => d._id)).toEqual([
      deliveryId(EMAIL_TYPE, "ORDER-a"),
      deliveryId(EMAIL_TYPE, "ORDER-b"),
      deliveryId(EMAIL_TYPE, "ORDER-c"),
    ]);
  });

  it("excludes sent and ambiguous rows even when their stale nextAttemptAt is in the past", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, "ORDER-sent");
    await claimDeliveryAutomatic(col, EMAIL_TYPE, "ORDER-sent", "owner-a");
    await markSent(col, EMAIL_TYPE, "ORDER-sent", "owner-a", "msg_1");

    await ensurePendingDelivery(col, EMAIL_TYPE, "ORDER-amb");
    await claimDeliveryAutomatic(col, EMAIL_TYPE, "ORDER-amb", "owner-b");
    await markFailed(col, EMAIL_TYPE, "ORDER-amb", "owner-b", "boom");
    await col.findOneAndUpdate(
      { _id: deliveryId(EMAIL_TYPE, "ORDER-amb") },
      { $set: { nextAttemptAt: new Date(Date.now() - 100000) } },
      { returnDocument: "after" }
    );
    await markAmbiguous(col, EMAIL_TYPE, "ORDER-amb");

    const due = await findDueAutomaticDeliveries(col);
    expect(due.length).toBe(0);
  });

  it("excludes rows whose automatic attempts are already exhausted", async () => {
    const col = createMockDeliveryCollection();
    await ensurePendingDelivery(col, EMAIL_TYPE, ORDER_ID);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await claimDeliveryAutomatic(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`);
      await markFailed(col, EMAIL_TYPE, ORDER_ID, `owner-${i}`, "fail");
      await col.findOneAndUpdate(
        { _id: deliveryId(EMAIL_TYPE, ORDER_ID) },
        { $set: { nextAttemptAt: new Date(0) } },
        { returnDocument: "after" }
      );
    }
    const due = await findDueAutomaticDeliveries(col);
    expect(due.length).toBe(0);
  });
});
