import { Router, type IRouter } from "express";
import { ethers } from "ethers";
import { MAINNET_CHAINS, MAINNET_RELEASE } from "@workspace/arc-relay-sdk/mainnet";
import { relayJournalTable } from "@workspace/db";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { randomUUID } from "node:crypto";

const router: IRouter = Router();
export const MAINNET_RELAY_CHAIN_IDS = [5042, 8453] as const;

export function isSupportedRelayChainId(value: number): value is (typeof MAINNET_RELAY_CHAIN_IDS)[number] {
  return MAINNET_RELAY_CHAIN_IDS.includes(value as (typeof MAINNET_RELAY_CHAIN_IDS)[number]);
}

export function getRelayPrivateKey(
  environment: Partial<Record<"RELAYER_PRIVATE_KEY" | "DEPLOYER_PRIVATE_KEY", string | undefined>> = process.env,
): string | undefined {
  return environment.RELAYER_PRIVATE_KEY;
}

// ── Relay replay protection ───────────────────────────────────────────────────
// Key: keccak256(messageBytes) — matches the canonical CCTP message hash used
// by Circle's Iris API.  Uniquely identifies a CCTP message.
// usedMessages  — permanently fulfilled; blocks all future replays.
// pendingMessages — currently in-flight; blocks concurrent duplicates.
const usedMessages    = new Set<string>();
const pendingMessages = new Set<string>();

const RELAY_LEASE_MS = 90_000;
type JournalClaim =
  | { kind: "claimed"; owner: string }
  | { kind: "complete"; txHash: string }
  | { kind: "broadcast"; txHash: string }
  | { kind: "pending" };

async function claimDurableReplay(messageHash: string, destinationChainId: number): Promise<JournalClaim> {
  if (!process.env["DATABASE_URL"]) throw new Error("Durable relay journal is not configured");
  const { db } = await import("@workspace/db");
  const owner = randomUUID();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + RELAY_LEASE_MS);
  // Insert is atomic and deliberately does not treat infrastructure errors as
  // duplicates. A stale PENDING lease can be reclaimed in one conditional UPDATE.
  await db.insert(relayJournalTable).values({
    messageHash, destinationChainId, status: "PENDING", leaseOwner: owner, leaseUntil, attempts: 1,
  }).onConflictDoNothing();
  const rows = await db.select().from(relayJournalTable).where(eq(relayJournalTable.messageHash, messageHash)).limit(1);
  const row = rows[0];
  if (!row) throw new Error("Relay journal claim disappeared");
  if (row.status === "COMPLETE") return { kind: "complete", txHash: row.txHash ?? "" };
  if (row.status === "BROADCAST") return { kind: "broadcast", txHash: row.txHash ?? "" };
  const reclaimable = row.leaseUntil === null || row.leaseUntil < now;
  if (row.leaseOwner === owner || (row.status === "PENDING" && reclaimable)) {
    const updated = await db.update(relayJournalTable).set({
      leaseOwner: owner, leaseUntil, attempts: (row.attempts ?? 0) + (row.leaseOwner === owner ? 0 : 1),
    }).where(and(
      eq(relayJournalTable.messageHash, messageHash),
      eq(relayJournalTable.status, "PENDING"),
      or(isNull(relayJournalTable.leaseUntil), lt(relayJournalTable.leaseUntil, now)),
    )).returning({ messageHash: relayJournalTable.messageHash });
    if (updated.length > 0 || row.leaseOwner === owner) return { kind: "claimed", owner };
  }
  return { kind: "pending" };
}

async function markDurableReplayBroadcast(messageHash: string, owner: string, txHash: string): Promise<void> {
  const { db } = await import("@workspace/db");
  await db.update(relayJournalTable)
    .set({ status: "BROADCAST", txHash, leaseOwner: owner, leaseUntil: null })
    .where(and(eq(relayJournalTable.messageHash, messageHash), eq(relayJournalTable.leaseOwner, owner)));
}

async function finishDurableReplay(messageHash: string, txHash: string): Promise<void> {
  const { db } = await import("@workspace/db");
  await db.update(relayJournalTable).set({ status: "COMPLETE", txHash, leaseOwner: null, leaseUntil: null, completedAt: new Date() })
    .where(eq(relayJournalTable.messageHash, messageHash));
}

async function releaseDurableReplay(messageHash: string, owner: string): Promise<void> {
  const { db } = await import("@workspace/db");
  await db.delete(relayJournalTable).where(and(eq(relayJournalTable.messageHash, messageHash), eq(relayJournalTable.leaseOwner, owner)));
}

async function dbReleaseBroadcast(messageHash: string, txHash: string): Promise<boolean> {
  const { db } = await import("@workspace/db");
  const rows = await db.update(relayJournalTable)
    .set({ status: "PENDING", txHash: null, leaseOwner: null, leaseUntil: null })
    .where(and(eq(relayJournalTable.messageHash, messageHash), eq(relayJournalTable.status, "BROADCAST"), eq(relayJournalTable.txHash, txHash)))
    .returning({ messageHash: relayJournalTable.messageHash });
  return rows.length === 1;
}

// ── Dedicated relay operator address cache ────────────────────────────────────
let _cachedRelayerAddress: string | null = null;
function getRelayerAddress(privateKey: string): string {
  if (!_cachedRelayerAddress) {
    _cachedRelayerAddress = new ethers.Wallet(privateKey).address;
  }
  return _cachedRelayerAddress;
}

// ── Chain configs ─────────────────────────────────────────────────────────────
// Must stay in sync with artifacts/arc-bridge/src/lib/chains.ts
// GasRelayer addresses: v2-hardened (deployed 2026-06-16)

const CHAIN_CONFIGS: Record<number, {
  name: string;
  rpcUrl: string;
  rpcFallbacks: string[];
  gasRelayerAddress: string;
  gasLimitOverride?: bigint;
}> = {
  5042: {
    name: "Arc Mainnet",
    rpcUrl: MAINNET_CHAINS.ARC_MAINNET.rpcUrl,
    rpcFallbacks: MAINNET_CHAINS.ARC_MAINNET.rpcFallbacks,
    gasRelayerAddress: MAINNET_CHAINS.ARC_MAINNET.gasRelayer,
  },
  8453: {
    name: "Base Mainnet",
    rpcUrl: MAINNET_CHAINS.BASE_MAINNET.rpcUrl,
    rpcFallbacks: MAINNET_CHAINS.BASE_MAINNET.rpcFallbacks,
    gasRelayerAddress: MAINNET_CHAINS.BASE_MAINNET.gasRelayer,
  },
};

const GAS_RELAYER_ABI = [
  "function relay(bytes calldata message, bytes calldata attestation, address recipient, uint256 maxFee) external",
  "function relayFee() view returns (uint256)",
  "function paused() view returns (bool)",
];

// Max relay fee we'll accept in a request — 5 USDC (5_000_000 units)
const MAX_ACCEPTABLE_FEE = 5_000_000n;

type ChainConfig = (typeof CHAIN_CONFIGS)[number];
async function getProvider(chain: ChainConfig, expectedChainId?: number): Promise<ethers.JsonRpcProvider> {
  const urls = [chain.rpcUrl, ...chain.rpcFallbacks];
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const p = new ethers.JsonRpcProvider(url);
       await Promise.race([
        p.getBlockNumber(),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`RPC timeout: ${url}`)), 6_000)
        ),
      ]);
       if (expectedChainId !== undefined && (await p.getNetwork()).chainId !== BigInt(expectedChainId)) {
         throw new Error(`RPC ${url} is on the wrong chain`);
       }
       return p;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("All RPCs failed");
}

function bytes32Address(value: string): string {
  return `0x${value.slice(-40)}`.toLowerCase();
}

/**
 * CCTP V2 MessageSent is exactly 440 bytes for the canonical burn message.
 * Validate all bindings before loading the deployer key or constructing a
 * wallet. The final 64 bytes are the V2 hook recipient and maxFee.
 */
function validateCctpMessage(
  message: string,
  attestation: string,
  destination: { cctpDomain: number; gasRelayer: string; usdcAddress: string; tokenMessenger: string },
  source: { cctpDomain: number; gasRelayer: string; usdcAddress: string; tokenMessenger: string },
  recipient: string,
  maxFee: bigint,
): void {
  if (ethers.getBytes(message).length !== 440) throw new Error("CCTP V2 message must be exactly 440 bytes");
  if (ethers.getBytes(attestation).length < 65) throw new Error("Invalid Iris attestation");
  const readU32 = (offset: number) => Number(ethers.toBigInt(`0x${message.slice(2 + offset * 2, 2 + (offset + 4) * 2)}`));
  const read32 = (offset: number) => `0x${message.slice(2 + offset * 2, 2 + (offset + 32) * 2)}`.toLowerCase();
  if (readU32(4) !== source.cctpDomain || readU32(8) !== destination.cctpDomain) throw new Error("CCTP domain binding mismatch");
  if (read32(12) === `0x${"00".repeat(32)}`) throw new Error("CCTP nonce is zero");
  if (bytes32Address(read32(44)) !== source.tokenMessenger.toLowerCase()) throw new Error("CCTP header sender mismatch");
  if (bytes32Address(read32(76)) !== destination.tokenMessenger.toLowerCase()) throw new Error("CCTP header recipient mismatch");
  if (bytes32Address(read32(108)) !== destination.gasRelayer.toLowerCase()) throw new Error("CCTP destination caller mismatch");
  if (readU32(140) < 2000 || readU32(144) < 2000) throw new Error("CCTP finality is below the safe threshold");
  const body = 148;
  if (bytes32Address(read32(body + 4)) !== source.usdcAddress.toLowerCase()) throw new Error("CCTP burn token mismatch");
  if (bytes32Address(read32(body + 36)) !== destination.gasRelayer.toLowerCase()) throw new Error("CCTP mint recipient mismatch");
  if (bytes32Address(read32(body + 100)) !== source.gasRelayer.toLowerCase()) throw new Error("CCTP body message sender mismatch");
  // V2 hook data is recipient (bytes32) followed by maxFee (uint256).
  const hookRecipient = read32(376);
  const hookFee = ethers.toBigInt(`0x${message.slice(2 + 408 * 2, 2 + 440 * 2)}`);
  if (bytes32Address(hookRecipient) !== recipient.toLowerCase() || hookFee !== maxFee) {
    throw new Error("CCTP hook binding mismatch");
  }
}

/**
 * POST /api/relay
 *
 * Submits a GasRelayer.relay() transaction on behalf of the user.
 * The user burned USDC with mintRecipient = GasRelayer contract, so the contract
 * receives the minted USDC and forwards (amount - relayFee) to `recipient`.
 *
 * Body:
 *   message      — 0x-prefixed hex bytes from the CCTP MessageSent event
 *   attestation  — 0x-prefixed hex attestation from Circle Iris
 *   recipient    — user wallet address on the destination chain
 *   destChainId  — destination chain ID (number)
 *   maxFee       — maximum relay fee in USDC units (string, 6 decimals)
 *
 * Returns:
 *   { txHash, relayFee, chain }  on success
 *   { error }                    on failure
 */
/**
 * GET /api/relay/fee?chainId=<number>
 *
 * Returns the current relay fee for the specified destination chain,
 * read live from the on-chain GasRelayer contract.
 *
 * Response: { chainId, relayFee, chain }
 */
router.get("/relay/fee", async (req, res) => {
  const { chainId } = req.query;

  if (!chainId || typeof chainId !== "string" || !/^\d+$/.test(chainId)) {
    res.status(400).json({ error: "Missing or invalid chainId query parameter" });
    return;
  }

  const id    = parseInt(chainId, 10);
  if (!isSupportedRelayChainId(id)) {
    res.status(400).json({ error: `Unsupported chainId: ${id}` });
    return;
  }
  const chain = CHAIN_CONFIGS[id];

  let provider: ethers.JsonRpcProvider;
  try {
    provider = await getProvider(chain, id);
  } catch {
    res.status(503).json({ error: `Cannot connect to ${chain.name} RPC` });
    return;
  }

  try {
    const contract = new ethers.Contract(chain.gasRelayerAddress, GAS_RELAYER_ABI, provider);
    const fee      = await contract.relayFee() as bigint;
    res.json({ chainId: id, relayFee: fee.toString(), chain: chain.name });
  } catch {
    res.status(503).json({ error: `Failed to read relay fee from ${chain.name}` });
  }
});

router.post("/relay", async (req, res) => {
  const { message, attestation, recipient, destChainId, maxFee } = req.body ?? {};

  // ── Input validation ──────────────────────────────────────────────────────
  // CCTP messages are ~300 bytes (≤ 610 hex chars + 0x prefix); minimum ~140 bytes = 282 chars.
  // Allow 4× headroom (2500 chars) to accommodate any future CCTP V2 extensions.
  // Enforce even hex length — each byte is exactly 2 hex chars.
  if (
    !message || typeof message !== "string" ||
    !/^0x([0-9a-fA-F]{2})+$/.test(message) ||
    message.length < 284 || message.length > 2500
  ) {
    res.status(400).json({ error: "Invalid message — must be 0x-prefixed even-length hex, 284–2500 chars" });
    return;
  }
  // Circle Iris attestations are 65 bytes (secp256k1) = 130 hex chars + "0x" prefix = 132 chars per signer.
  // CCTP V2 supports threshold (multi-sig) attestations: N × 65 bytes concatenated.
  // Cap at 16 signers: 2 + 16 × 130 = 2082 chars.  Enforce even hex length.
  if (
    !attestation || typeof attestation !== "string" ||
    !/^0x([0-9a-fA-F]{2})+$/.test(attestation) ||
    attestation.length < 132 || attestation.length > 2082
  ) {
    res.status(400).json({ error: "Invalid attestation — must be 0x-prefixed even-length hex, 132–2082 chars" });
    return;
  }
  if (!recipient || !ethers.isAddress(recipient)) {
    res.status(400).json({ error: "Invalid recipient address" });
    return;
  }
  if (!destChainId || typeof destChainId !== "number" || !Number.isInteger(destChainId)) {
    res.status(400).json({ error: "Invalid destChainId — must be an integer" });
    return;
  }
  if (!maxFee || typeof maxFee !== "string" || !/^\d+$/.test(maxFee)) {
    res.status(400).json({ error: "Invalid maxFee — must be a decimal string of USDC units" });
    return;
  }

  const maxFeeBig = BigInt(maxFee);
  if (maxFeeBig > MAX_ACCEPTABLE_FEE) {
    res.status(400).json({ error: `maxFee exceeds server limit of ${MAX_ACCEPTABLE_FEE} units` });
    return;
  }

  if (!isSupportedRelayChainId(destChainId)) {
    res.status(400).json({ error: `Unsupported destChainId: ${destChainId}` });
    return;
  }
  const chain = CHAIN_CONFIGS[destChainId];

  const mainnetDestination =
    destChainId === MAINNET_CHAINS.ARC_MAINNET.id
      ? MAINNET_CHAINS.ARC_MAINNET
      : destChainId === MAINNET_CHAINS.BASE_MAINNET.id
        ? MAINNET_CHAINS.BASE_MAINNET
        : null;
  if (mainnetDestination) {
    if (!MAINNET_RELEASE.features.relay.enabled) {
      res.status(503).json({ error: "Mainnet relay is not enabled" });
      return;
    }
    const source = destChainId === MAINNET_CHAINS.ARC_MAINNET.id
      ? MAINNET_CHAINS.BASE_MAINNET
      : MAINNET_CHAINS.ARC_MAINNET;
    try {
      validateCctpMessage(message, attestation, mainnetDestination, source, recipient, maxFeeBig);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid CCTP message bindings" });
      return;
    }
    // A process-local set is not durable replay protection. Do not sign until
    // a database journal is configured; operators must provision the journal
    // before flipping the release gate.
    if (!process.env["DATABASE_URL"]) {
      res.status(503).json({ error: "Durable relay journal is not configured" });
      return;
    }
  }

  // ── Replay protection ─────────────────────────────────────────────────────
  // Key on keccak256(messageBytes) — matches the canonical CCTP message hash.
  // message is a 0x-prefixed hex string; keccak256 decodes it to bytes first.
  const messageKey = ethers.keccak256(message);
  if (usedMessages.has(messageKey) || pendingMessages.has(messageKey)) {
    res.status(409).json({ error: "This CCTP message has already been relayed" });
    return;
  }
  pendingMessages.add(messageKey);

  // ── Submit relay tx ───────────────────────────────────────────────────────
  let provider: ethers.JsonRpcProvider;
  try {
    provider = await getProvider(chain, destChainId);
  } catch {
    pendingMessages.delete(messageKey);
    res.status(503).json({ error: `Cannot connect to ${chain.name} RPC` });
    return;
  }

  const readContract = new ethers.Contract(chain.gasRelayerAddress, GAS_RELAYER_ABI, provider);

  // ── Check paused before reading fee ──────────────────────────────────────
  let isPaused: boolean;
  let relayFeeOnChain: bigint;
  try {
    [isPaused, relayFeeOnChain] = await Promise.all([
      readContract.paused() as Promise<boolean>,
      readContract.relayFee() as Promise<bigint>,
    ]);
  } catch {
    pendingMessages.delete(messageKey);
    res.status(503).json({ error: "Failed to read relay contract state" });
    return;
  }

  if (isPaused) {
    pendingMessages.delete(messageKey);
    res.status(503).json({ error: "Relay service is temporarily paused — please try again later" });
    return;
  }

  if (relayFeeOnChain > maxFeeBig) {
    pendingMessages.delete(messageKey);
    res.status(400).json({
      error: `Current relay fee (${relayFeeOnChain.toString()} units) exceeds your maxFee (${maxFee} units)`,
    });
    return;
  }

  const privateKey = getRelayPrivateKey();
  if (!privateKey) {
    pendingMessages.delete(messageKey);
    res.status(503).json({ error: "Relay service is not configured (no relayer key)" });
    return;
  }

  let journalClaim: JournalClaim | undefined;
  if (mainnetDestination) {
    try {
      journalClaim = await claimDurableReplay(messageKey, destChainId);
    } catch {
      pendingMessages.delete(messageKey);
      res.status(503).json({ error: "Relay journal is unavailable" });
      return;
    }
    if (journalClaim.kind === "complete") {
      pendingMessages.delete(messageKey);
      res.json({ txHash: journalClaim.txHash, relayFee: relayFeeOnChain.toString(), chain: chain.name });
      return;
    }
    if (journalClaim.kind === "broadcast") {
      try {
        const receipt = await provider.getTransactionReceipt(journalClaim.txHash);
        if (receipt?.status === 1) {
          await finishDurableReplay(messageKey, journalClaim.txHash);
          res.json({ txHash: journalClaim.txHash, relayFee: relayFeeOnChain.toString(), chain: chain.name });
        } else if (receipt?.status === 0) {
          // The destination contract reverted, so CCTP was not consumed.
          // Release only this journal row's prior lease and permit a retry.
          const released = await dbReleaseBroadcast(messageKey, journalClaim.txHash);
          if (!released) res.status(409).json({ error: "Relay broadcast is being reconciled by another worker" });
          else res.status(409).json({ error: "Previous relay transaction reverted; retry the relay" });
        } else {
          res.status(202).json({ status: "pending", txHash: journalClaim.txHash, chain: chain.name });
        }
      } finally {
        // Every exit from this branch — including a reconciliation error — must
        // release the local in-flight claim, or all future retries for this
        // message would see a stale 409 even after the transaction confirmed.
        pendingMessages.delete(messageKey);
      }
      return;
    }
    if (journalClaim.kind === "pending") {
      pendingMessages.delete(messageKey);
      res.status(409).json({ error: "This CCTP message is currently being relayed" });
      return;
    }
  }

  void getRelayerAddress(privateKey); // warm cache before wallet construction
  const wallet = new ethers.Wallet(privateKey, provider);
  const contract = new ethers.Contract(chain.gasRelayerAddress, GAS_RELAYER_ABI, wallet);

  const overrides: Record<string, bigint> = {};
  if (chain.gasLimitOverride) overrides.gasLimit = chain.gasLimitOverride;

  let txHash = "";
  let broadcasted = false;
  try {
    const tx = await contract.relay(message, attestation, recipient, maxFeeBig, overrides);
    txHash = tx.hash;
    if (mainnetDestination && journalClaim?.kind === "claimed") {
      broadcasted = true;
      // Once a provider returned a hash, never release the lease on an
      // error: the transaction may be in the mempool even if journaling fails.
      await markDurableReplayBroadcast(messageKey, journalClaim.owner, txHash);
    }
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) {
      throw new Error("Relay transaction did not confirm successfully");
    }
    if (mainnetDestination) await finishDurableReplay(messageKey, txHash);
    // Mark as permanently fulfilled before returning — prevents replays
    usedMessages.add(messageKey);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const reason = (err as { reason?: string })?.reason;
    if (mainnetDestination && journalClaim?.kind === "claimed" && !broadcasted) {
      // No transaction hash was persisted: release only our lease so a
      // concurrent/restarted worker cannot steal a live claim.
      try { await releaseDurableReplay(messageKey, journalClaim.owner); } catch { /* surface original send error */ }
    }
    pendingMessages.delete(messageKey);
    res.status(500).json({
      error: `Relay transaction failed: ${reason ?? msg.slice(0, 200)}`,
    });
    return;
  } finally {
    pendingMessages.delete(messageKey);
  }

  res.json({
    txHash,
    relayFee: relayFeeOnChain.toString(),
    chain: chain.name,
  });
});

export default router;
