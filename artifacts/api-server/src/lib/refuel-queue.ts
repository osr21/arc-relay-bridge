import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { db, pool, refuelPayoutsTable, type RefuelPayout } from "@workspace/db";

/**
 * Small, injectable queue coordinator. The payout processor is supplied by
 * the API route so tests can exercise leasing/concurrency without a signer.
 * PostgreSQL's transaction advisory lock serializes all workers for a signer.
 */
export async function runRefuelQueueOnce(
  signerAddress: string,
  process: (row: RefuelPayout) => Promise<void>,
  workerId = `refuel-${globalThis.process.pid}`,
): Promise<number> {
  const now = new Date();
  const lockClient = await pool.connect();
  try {
    // Session-scoped lock is held while the processor uses the normal Drizzle
    // pool for signing/update queries. An xact lock here would deadlock on
    // the lease row when processPayout updates it through another connection.
    await lockClient.query("select pg_advisory_lock(hashtext($1))", [`refuel:${signerAddress.toLowerCase()}`]);
    const leased = await db.transaction(async (tx) => {
    const rows = await tx.select().from(refuelPayoutsTable)
      .where(and(
        inArray(refuelPayoutsTable.status, ["READY", "SIGNED", "BROADCAST"]),
        or(isNull(refuelPayoutsTable.leaseUntil), lt(refuelPayoutsTable.leaseUntil, now)),
      )).limit(20);
    const until = new Date(now.getTime() + 30_000);
    const acquired: RefuelPayout[] = [];
    for (const row of rows) {
      const [claimed] = await tx.update(refuelPayoutsTable).set({ leaseOwner: workerId, leaseUntil: until, updatedAt: now })
        .where(and(eq(refuelPayoutsTable.id, row.id), or(
          isNull(refuelPayoutsTable.leaseUntil), lt(refuelPayoutsTable.leaseUntil, now),
        ))).returning();
      if (claimed) acquired.push(claimed);
    }
    return acquired;
  });
    // The lease transaction is committed, but the session advisory lock stays
    // held through reload, nonce allocation, signing, and durable updates.
    for (const leasedRow of leased) {
      try {
        const [row] = await db.select().from(refuelPayoutsTable)
          .where(and(eq(refuelPayoutsTable.id, leasedRow.id), eq(refuelPayoutsTable.leaseOwner, workerId))).limit(1);
        if (row) await process(row);
      } catch {
        // The processor persists a sanitized error; release this lease and
        // continue processing other claims without aborting the transaction.
      } finally {
        await db.update(refuelPayoutsTable).set({ leaseOwner: null, leaseUntil: null, updatedAt: new Date() })
          .where(and(eq(refuelPayoutsTable.id, leasedRow.id), eq(refuelPayoutsTable.leaseOwner, workerId)));
      }
    }
    return leased.length;
  } finally {
    await lockClient.query("select pg_advisory_unlock(hashtext($1))", [`refuel:${signerAddress.toLowerCase()}`]).catch(() => undefined);
    lockClient.release();
  }
}