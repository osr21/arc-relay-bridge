import { pgTable, text, bigint, boolean, integer, index, timestamp, numeric, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const usdcTransfersTable = pgTable(
  "usdc_transfers",
  {
    id:           text("id").primaryKey(),          // txHash-logIndex
    blockNumber:  bigint("block_number", { mode: "bigint" }).notNull(),
    blockTime:    timestamp("block_time", { withTimezone: true }).notNull(),
    txHash:       text("tx_hash").notNull(),
    logIndex:     bigint("log_index", { mode: "bigint" }).notNull(),
    fromAddress:  text("from_address").notNull(),
    toAddress:    text("to_address").notNull(),
    amountNative: text("amount_native").notNull(),  // 18-decimal bigint as string
    amountUsdc:   numeric("amount_usdc", { precision: 28, scale: 6 }).notNull(), // 6-decimal
    transferType: text("transfer_type").notNull(),  // NATIVE_SEND | ERC20_TRANSFER | MINT | BURN
    isNativeLog:  boolean("is_native_log").notNull(),
    createdAt:    timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("usdc_transfers_block_number_idx").on(t.blockNumber),
    index("usdc_transfers_from_idx").on(t.fromAddress),
    index("usdc_transfers_to_idx").on(t.toAddress),
    index("usdc_transfers_tx_hash_idx").on(t.txHash),
  ]
);

export const insertUsdcTransferSchema = createInsertSchema(usdcTransfersTable);
export const selectUsdcTransferSchema = createSelectSchema(usdcTransfersTable);
export type InsertUsdcTransfer = z.infer<typeof insertUsdcTransferSchema>;
export type UsdcTransfer = typeof usdcTransfersTable.$inferSelect;

/**
 * Durable refuel accounting ledger.  A row is created before a payout is
 * broadcast and is never deleted; this makes retries and process restarts
 * safe even when the RPC response is lost after broadcast.
 */
export const refuelPayoutsTable = pgTable(
  "refuel_payouts",
  {
    id: text("id").primaryKey(),
    arcTxHash: text("arc_tx_hash").notNull(),
    destinationChainId: integer("destination_chain_id").notNull(),
    recipient: text("recipient").notNull(),
    sender: text("sender").notNull(),
    usdcAmount: text("usdc_amount").notNull(),
    nativeAmount: text("native_amount").notNull(),
    status: text("status").notNull().default("READY"), // READY | SIGNED | BROADCAST | CONFIRMED | FAILED
    payoutTxHash: text("payout_tx_hash"),
    payoutNonce: bigint("payout_nonce", { mode: "bigint" }),
    rawSignedTx: text("raw_signed_tx"),
    attempts: integer("attempts").notNull().default(0),
    leaseOwner: text("lease_owner"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("refuel_payouts_arc_tx_hash_uidx").on(t.arcTxHash),
    uniqueIndex("refuel_payouts_destination_nonce_uidx").on(t.destinationChainId, t.payoutNonce),
    index("refuel_payouts_status_idx").on(t.status),
  ],
);

export const insertRefuelPayoutSchema = createInsertSchema(refuelPayoutsTable);
export const selectRefuelPayoutSchema = createSelectSchema(refuelPayoutsTable);
export type InsertRefuelPayout = z.infer<typeof insertRefuelPayoutSchema>;
export type RefuelPayout = typeof refuelPayoutsTable.$inferSelect;
