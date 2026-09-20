import { Router, type IRouter } from "express";
import { ethers } from "ethers";
import { db, refuelPayoutsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { runRefuelQueueOnce } from "../lib/refuel-queue";
import { logger } from "../lib/logger";
import { MAINNET_RELEASE } from "@workspace/arc-relay-sdk/mainnet";

const router: IRouter = Router();

// ── Arc source chain ──────────────────────────────────────────────────────────
const ARC_TESTNET_RPC_URLS = [
  "https://rpc.drpc.testnet.arc.network",
  "https://rpc.testnet.arc.network",
];
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const ARC_MAINNET_RPC_URLS = ["https://rpc.mainnet.arc.io"];
const BASE_MAINNET: DestChain = {
  name: "Base Mainnet", shortName: "Base", symbol: "ETH",
  rpcUrls: ["https://mainnet.base.org"], bandSymbol: "ETH",
  explorerUrl: "https://basescan.org",
};

const USDC_TRANSFER_ABI = [
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];

// ── Destination chains ────────────────────────────────────────────────────────
interface DestChain {
  name: string;
  shortName: string;
  symbol: string;
  rpcUrls: string[];
  bandSymbol: string;
  explorerUrl: string;
}

const DEST_CHAINS: Record<number, DestChain> = {
  11155111: {
    name: "Ethereum Sepolia",
    shortName: "Sepolia",
    symbol: "ETH",
    rpcUrls: [
      "https://ethereum-sepolia-rpc.publicnode.com",
      "https://sepolia.drpc.org",
      "https://1rpc.io/sepolia",
    ],
    bandSymbol: "ETH",
    explorerUrl: "https://sepolia.etherscan.io",
  },
  84532: {
    name: "Base Sepolia",
    shortName: "Base",
    symbol: "ETH",
    rpcUrls: [
      "https://sepolia.base.org",
      "https://base-sepolia.drpc.org",
      "https://base-sepolia-rpc.publicnode.com",
    ],
    bandSymbol: "ETH",
    explorerUrl: "https://sepolia.basescan.org",
  },
  43113: {
    name: "Avalanche Fuji",
    shortName: "Fuji",
    symbol: "AVAX",
    rpcUrls: [
      "https://api.avax-test.network/ext/bc/C/rpc",
      "https://avalanche-fuji.drpc.org",
    ],
    bandSymbol: "AVAX",
    explorerUrl: "https://testnet.snowtrace.io",
  },
};

// Mainnet is deliberately a separate profile: no testnet RPC, chain ID, or
// destination object can be selected by a mainnet request.
const MAINNET_DEST_CHAINS: Record<number, DestChain> = { 8453: BASE_MAINNET };
function refuelProfile() {
  return process.env["ARC_NETWORK_ENV"] === "testnet"
    ? { sourceRpc: ARC_TESTNET_RPC_URLS, sourceUsdc: ARC_USDC, destinations: DEST_CHAINS }
    : { sourceRpc: ARC_MAINNET_RPC_URLS, sourceUsdc: "0x3600000000000000000000000000000000000000", destinations: MAINNET_DEST_CHAINS };
}

// ── Limits ────────────────────────────────────────────────────────────────────
const SERVICE_FEE_BPS = 500n;      // 5% — covers relayer gas costs
const MIN_USDC = 500_000n;         // 0.5 USDC
const MAX_USDC = 10_000_000n;      // 10 USDC

// Minimum native-token reserve kept in the relayer wallet after each send.
// A simple ETH/AVAX transfer costs 21 000 gas. At up to 25 gwei that is
// ~525 000 gwei (~0.000525 ETH/AVAX). We keep 10× headroom so the relayer
// never lands in a state where it has native tokens but cannot broadcast.
const GAS_RESERVE_WEI = 5_250_000_000_000n; // ≈ 0.00525 ETH/AVAX

// The database ledger is the source of truth across restarts. This set only
// closes the small concurrent-request window before the unique DB constraint.
const pendingArcTxHashes = new Set<string>();

function safeQueueError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/\S+/gi, "[rpc]")
    .replace(/(?:0x)[0-9a-f]{64}/gi, "[tx]")
    .slice(0, 240);
}

/**
 * Resume one durable payout. The raw transaction is committed before the
 * first broadcast, so a timeout can only cause rebroadcast of the same hash.
 */
export async function processPayout(row: typeof refuelPayoutsTable.$inferSelect, privateKey: string) {
  const chain = refuelProfile().destinations[row.destinationChainId];
  if (!chain) throw new Error("Unsupported payout destination");
  const provider = await getRpcProvider(chain.rpcUrls);
  const wallet = new ethers.Wallet(privateKey).connect(provider);

  if (row.status === "CONFIRMED") return row.payoutTxHash;
  if (row.status === "FAILED") throw new Error(row.lastError ?? "Payout permanently failed");

  let raw = row.rawSignedTx;
  let txHash = row.payoutTxHash;
  if (!raw) {
    const nonce = await provider.getTransactionCount(wallet.address, "pending");
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.gasPrice;
    if (gasPrice === null) throw new Error("Destination gas price unavailable");
    const signed = await wallet.signTransaction({
      to: row.recipient,
      value: BigInt(row.nativeAmount),
      nonce,
      gasLimit: 21_000n,
      gasPrice,
      chainId: (await provider.getNetwork()).chainId,
    });
    raw = signed;
    txHash = ethers.keccak256(raw);
    await db.update(refuelPayoutsTable).set({
      status: "SIGNED", payoutNonce: BigInt(nonce), rawSignedTx: raw,
      payoutTxHash: txHash, attempts: (row.attempts ?? 0) + 1,
      updatedAt: new Date(),
    }).where(eq(refuelPayoutsTable.id, row.id));
  }

  // A receipt check makes restart after a successful broadcast idempotent.
  if (txHash) {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (receipt) {
      if (receipt.status !== 1) {
        await db.update(refuelPayoutsTable).set({ status: "FAILED", lastError: "Destination payout reverted", updatedAt: new Date() })
          .where(eq(refuelPayoutsTable.id, row.id));
        throw new Error("Destination payout reverted");
      }
      await db.update(refuelPayoutsTable).set({ status: "CONFIRMED", updatedAt: new Date() })
        .where(eq(refuelPayoutsTable.id, row.id));
      return txHash;
    }
  }

  // sendTransaction(raw) is safe on retries: it submits the same nonce/hash.
  const sent = await provider.broadcastTransaction(raw);
  txHash = sent.hash;
  await db.update(refuelPayoutsTable).set({
    status: "BROADCAST", payoutTxHash: txHash, attempts: (row.attempts ?? 0) + 1,
    updatedAt: new Date(),
  }).where(eq(refuelPayoutsTable.id, row.id));
  const receipt = await Promise.race([
    sent.wait(1),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
  ]);
  if (receipt && receipt.status !== 1) {
    await db.update(refuelPayoutsTable).set({
      status: "FAILED", lastError: "Destination payout reverted", updatedAt: new Date(),
    }).where(eq(refuelPayoutsTable.id, row.id));
    throw new Error("Destination payout reverted");
  }
  if (receipt) {
    await db.update(refuelPayoutsTable).set({ status: "CONFIRMED", updatedAt: new Date() })
      .where(eq(refuelPayoutsTable.id, row.id));
  }
  return txHash;
}

async function resumePayout(id: string, privateKey: string) {
  const signer = new ethers.Wallet(privateKey);
  await runRefuelQueueOnce(signer.address, async (row) => {
    if (row.id === id) await processPayout(row, privateKey);
  }, `request-${id}`);
  return (await db.select().from(refuelPayoutsTable)
    .where(eq(refuelPayoutsTable.id, id)).limit(1))[0];
}

// ── Deployer address cache ─────────────────────────────────────────────────
// Derive once at first use rather than re-instantiating a Wallet on every request.
let _cachedDeployerAddress: string | null = null;
function getDeployerAddress(privateKey: string): string {
  if (!_cachedDeployerAddress) {
    _cachedDeployerAddress = new ethers.Wallet(privateKey).address;
  }
  return _cachedDeployerAddress;
}

// ── Price source: CoinGecko free /simple/price ───────────────────────────────
// Band oracle on Arc Testnet only has USDC/USD; ETH and AVAX are not available.
// CoinGecko's free endpoint requires no API key.
const GECKO_IDS: Record<string, string> = {
  ETH: "ethereum",
  AVAX: "avalanche-2",
};

// Hardcoded fallback prices (testnet only — exact value doesn't matter for testnet)
const FALLBACK_USD: Record<string, number> = {
  ETH: 3_500,
  AVAX: 30,
};

// ── Price cache ───────────────────────────────────────────────────────────────
const priceCache = new Map<string, { rate: bigint; fetchedAt: number }>();
const PRICE_CACHE_TTL = 60_000; // 60 s — longer TTL to reduce CoinGecko calls

// ── Helpers ───────────────────────────────────────────────────────────────────

async function getRpcProvider(urls: string[]): Promise<ethers.JsonRpcProvider> {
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
      return p;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("All RPCs failed");
}

/**
 * Returns a 1e18-scaled USD price for a native token symbol (ETH, AVAX).
 * Fetches from CoinGecko free API; falls back to hardcoded testnet defaults.
 *
 * 1e18-scaled means: $3600 ETH → 3600n * 10n**18n
 * This matches the Band oracle output format used in calcNativeWei().
 */
async function getNativePrice(symbol: string): Promise<bigint> {
  const now = Date.now();
  const cached = priceCache.get(symbol);
  if (cached && now - cached.fetchedAt < PRICE_CACHE_TTL) return cached.rate;

  const geckoId = GECKO_IDS[symbol];
  let usdPrice: number = FALLBACK_USD[symbol] ?? 1;

  if (geckoId) {
    try {
      const url = `https://api.coingecko.com/api/v3/simple/price?ids=${geckoId}&vs_currencies=usd`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const data = await res.json() as Record<string, { usd?: number }>;
        const fetched = data[geckoId]?.usd;
        if (fetched && fetched > 0) usdPrice = fetched;
      }
    } catch {
      // Network error — use fallback silently
    }
  }

  // Convert to 1e18-scaled bigint: $3600.50 → BigInt(3600500000) * 10n**9n
  // (split into two safe-integer multiplications to avoid precision loss)
  const rate = BigInt(Math.round(usdPrice * 1e6)) * 10n ** 12n;
  priceCache.set(symbol, { rate, fetchedAt: now });
  return rate;
}

/**
 * Native wei from USDC units.
 *
 * Price rate is 1e18-scaled USD per native token (e.g. ETH=$3600 → rate=3600×1e18).
 * USDC has 6 decimals.
 *
 *   nativeWei = (usdcUnits / 1e6) / (rate / 1e18) × 1e18
 *             = usdcUnits × 1e30 / rate          (gross, pre-fee)
 *             × (10000 - feeBps) / 10000          (after service fee)
 *
 * Verification (1 USDC, ETH at $3600, rate = 3600×1e18):
 *   1e6 × 1e30 / (3600×1e18) = 1e36 / 3.6e21 ≈ 2.78e14 wei ≈ 0.000278 ETH ✓
 */
function calcNativeWei(usdcUnits: bigint, nativeRate: bigint): bigint {
  return (usdcUnits * 10n ** 30n * (10000n - SERVICE_FEE_BPS)) / (nativeRate * 10000n);
}

// ── GET /api/gasrefuel/quote ──────────────────────────────────────────────────

router.get("/gasrefuel/quote", async (req, res) => {
  const { destChainId, usdcAmount } = req.query;

  if (!destChainId || typeof destChainId !== "string" || !/^\d+$/.test(destChainId)) {
    res.status(400).json({ error: "Invalid destChainId" });
    return;
  }
  if (!usdcAmount || typeof usdcAmount !== "string" || !/^\d+$/.test(usdcAmount)) {
    res.status(400).json({ error: "Invalid usdcAmount — decimal string of 6-decimal USDC units" });
    return;
  }

  const chainId = parseInt(destChainId, 10);
  const chain = refuelProfile().destinations[chainId];
  if (!chain) {
    res.status(400).json({ error: `Unsupported destChainId: ${chainId}` });
    return;
  }

  const usdcBig = BigInt(usdcAmount);
  if (usdcBig < MIN_USDC || usdcBig > MAX_USDC) {
    res.status(400).json({
      error: `usdcAmount must be between ${MIN_USDC} (0.5 USDC) and ${MAX_USDC} (10 USDC) units`,
      min: MIN_USDC.toString(),
      max: MAX_USDC.toString(),
    });
    return;
  }

  const privateKey = process.env["DEPLOYER_PRIVATE_KEY"];
  if (!privateKey) {
    res.status(503).json({ error: "Refuel service not configured" });
    return;
  }

  try {
    const deployerAddress = getDeployerAddress(privateKey);

    const [nativeRate, destProvider] = await Promise.all([
      getNativePrice(chain.bandSymbol),
      getRpcProvider(chain.rpcUrls),
    ]);

    const nativeWei = calcNativeWei(usdcBig, nativeRate);
    const liquidity = await destProvider.getBalance(deployerAddress);

    res.json({
      destChainId: chainId,
      destChain: chain.name,
      nativeSymbol: chain.symbol,
      usdcAmount: usdcAmount,
      nativeAmount: nativeWei.toString(),
      nativeAmountFormatted: parseFloat(ethers.formatEther(nativeWei)).toFixed(8),
      nativeUsdRate: nativeRate.toString(),
      serviceFeePercent: (Number(SERVICE_FEE_BPS) / 100).toFixed(0),
      depositAddress: deployerAddress,
      liquidityAvailable: liquidity.toString(),
      liquidityFormatted: parseFloat(ethers.formatEther(liquidity)).toFixed(6),
      sufficient: liquidity >= nativeWei,
      validUntil: Date.now() + 2 * 60 * 1000,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120);
    req.log.error({ err }, "gasrefuel quote error");
    res.status(503).json({ error: `Quote unavailable: ${msg}` });
  }
});

// The worker is enabled for testnet, or for mainnet only after the reviewed
// capability is explicitly enabled. With the current preparing release this
// is false, so the timer cannot bypass the mainnet safety gate.
const queueAllowed = process.env["ARC_NETWORK_ENV"] === "testnet" ||
  (process.env["ARC_NETWORK_ENV"] === "mainnet" && MAINNET_RELEASE.features.refuel.enabled);
if (queueAllowed) {
  const queueTimer = setInterval(async () => {
    const key = process.env["DEPLOYER_PRIVATE_KEY"];
    if (!key) return;
    try {
      const signer = new ethers.Wallet(key);
      await runRefuelQueueOnce(signer.address, async (row) => { await processPayout(row, key); });
    } catch (error) {
      // Queue failures are persisted per claim by the request path; do not
      // crash the API process because one worker tick failed.
      logger.error({ err: safeQueueError(error) }, "refuel queue tick failed");
    }
  }, 15_000);
  queueTimer.unref();
}

// ── GET /api/gasrefuel/liquidity ──────────────────────────────────────────────

router.get("/gasrefuel/liquidity", async (req, res) => {
  const privateKey = process.env["DEPLOYER_PRIVATE_KEY"];
  if (!privateKey) {
    res.status(503).json({ error: "Refuel service not configured" });
    return;
  }

  const deployerAddress = getDeployerAddress(privateKey);

  const results = await Promise.allSettled(
    Object.entries(refuelProfile().destinations).map(async ([chainIdStr, chain]) => {
      const provider = new ethers.JsonRpcProvider(chain.rpcUrls[0]);
      const balance = await Promise.race([
        provider.getBalance(deployerAddress),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 6_000)),
      ]);
      return {
        chainId: parseInt(chainIdStr, 10),
        name: chain.name,
        shortName: chain.shortName,
        symbol: chain.symbol,
        balance: (balance as bigint).toString(),
        balanceFormatted: parseFloat(ethers.formatEther(balance as bigint)).toFixed(6),
        explorerUrl: chain.explorerUrl,
      };
    })
  );

  const liquidity = results.map((r, i) => {
    const [chainIdStr, chain] = Object.entries(refuelProfile().destinations)[i];
    if (r.status === "fulfilled") return r.value;
    return {
      chainId: parseInt(chainIdStr, 10),
      name: chain.name,
      shortName: chain.shortName,
      symbol: chain.symbol,
      balance: null,
      balanceFormatted: null,
      error: (r.reason as Error)?.message ?? "RPC error",
      explorerUrl: chain.explorerUrl,
    };
  });

  res.json({ deployerAddress, liquidity });
});

// Restart-safe recovery state for clients/operators. This is read-only and
// deliberately exposes no signer or internal RPC information.
router.get("/gasrefuel/status/:arcTxHash", async (req, res) => {
  const hash = req.params.arcTxHash?.toLowerCase();
  if (!hash || !/^0x[0-9a-f]{64}$/.test(hash)) {
    res.status(400).json({ error: "Invalid arcTxHash" });
    return;
  }
  const [payout] = await db.select({
    arcTxHash: refuelPayoutsTable.arcTxHash,
    destinationChainId: refuelPayoutsTable.destinationChainId,
    recipient: refuelPayoutsTable.recipient,
    nativeAmount: refuelPayoutsTable.nativeAmount,
    status: refuelPayoutsTable.status,
    payoutTxHash: refuelPayoutsTable.payoutTxHash,
    payoutNonce: refuelPayoutsTable.payoutNonce,
    attempts: refuelPayoutsTable.attempts,
    lastError: refuelPayoutsTable.lastError,
    updatedAt: refuelPayoutsTable.updatedAt,
  }).from(refuelPayoutsTable)
    .where(eq(refuelPayoutsTable.arcTxHash, hash)).limit(1);
  if (!payout) {
    res.status(404).json({ error: "No payout claim for this Arc transaction" });
    return;
  }
  res.json(payout);
});

// ── POST /api/gasrefuel/submit ────────────────────────────────────────────────

router.post("/gasrefuel/submit", async (req, res) => {
  const { arcTxHash, destChainId, recipient } = req.body ?? {};

  if (!arcTxHash || typeof arcTxHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(arcTxHash)) {
    res.status(400).json({ error: "Invalid arcTxHash" });
    return;
  }
  if (!destChainId || typeof destChainId !== "number" || !Number.isInteger(destChainId)) {
    res.status(400).json({ error: "Invalid destChainId — must be an integer" });
    return;
  }
  if (!recipient || !ethers.isAddress(recipient)) {
    res.status(400).json({ error: "Invalid recipient address" });
    return;
  }

  const chain = refuelProfile().destinations[destChainId];
  if (!chain) {
    res.status(400).json({ error: `Unsupported destChainId: ${destChainId}` });
    return;
  }

  const privateKey = process.env["DEPLOYER_PRIVATE_KEY"];
  if (!privateKey) {
    res.status(503).json({ error: "Refuel service not configured" });
    return;
  }

  const normalizedHash = arcTxHash.toLowerCase();
  if (pendingArcTxHashes.has(normalizedHash)) {
    res.status(409).json({ error: "This Arc transaction has already been fulfilled" });
    return;
  }
  const [existing] = await db.select({ status: refuelPayoutsTable.status })
    .from(refuelPayoutsTable)
    .where(eq(refuelPayoutsTable.arcTxHash, normalizedHash))
    .limit(1);
  if (existing) {
    const privateKey = process.env["DEPLOYER_PRIVATE_KEY"];
    if (!privateKey) { res.status(503).json({ error: "Refuel service not configured" }); return; }
    try {
      const state = await resumePayout(normalizedHash, privateKey);
      res.status(state?.status === "CONFIRMED" ? 200 : 202).json({
        status: state?.status === "CONFIRMED" ? "CONFIRMED" : "PENDING",
        fulfillmentTxHash: state?.payoutTxHash, arcTxHash: normalizedHash,
      });
    } catch (error) {
      res.status(409).json({ error: "Payout is pending reconciliation", status: existing.status, detail: safeQueueError(error) });
    }
    return;
  }

  // Mark in-flight immediately — concurrent duplicates will 409 from here on
  pendingArcTxHashes.add(normalizedHash);

  try {
    // Step 1 — verify USDC Transfer on Arc ────────────────────────────────────
    const profile = refuelProfile();
    const arcProvider = await getRpcProvider(profile.sourceRpc);
    const receipt = await Promise.race([
      arcProvider.getTransactionReceipt(arcTxHash),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Arc RPC timeout")), 10_000)),
    ]);

    if (!receipt) {
      res.status(400).json({ error: "Arc transaction not found or not yet confirmed" });
      return;
    }

    if (receipt.status !== 1) {
      res.status(400).json({ error: "Arc transaction reverted — no USDC was transferred" });
      return;
    }

    const deployerWallet = new ethers.Wallet(privateKey);
    const deployerAddress = deployerWallet.address;
    const iface = new ethers.Interface(USDC_TRANSFER_ABI);
    let transferredAmount: bigint | null = null;
    let senderAddress: string | null = null;

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== profile.sourceUsdc.toLowerCase()) continue;
      try {
        const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
        if (
          parsed?.name === "Transfer" &&
          (parsed.args[1] as string).toLowerCase() === deployerAddress.toLowerCase()
        ) {
          transferredAmount = parsed.args[2] as bigint;
          senderAddress = parsed.args[0] as string;
          break;
        }
      } catch {
        /* not a Transfer we care about */
      }
    }

    if (transferredAmount === null || senderAddress === null) {
      res.status(400).json({
        error: "No USDC transfer to the refuel deposit address found in this transaction",
      });
      return;
    }

    // Anti-front-run: verify the recipient matches the USDC sender.
    // Without this check, anyone watching Arc could race to claim the payout
    // to their own address using a victim's arcTxHash.
    if (recipient.toLowerCase() !== senderAddress.toLowerCase()) {
      res.status(400).json({
        error: "Recipient must match the address that sent USDC — submit from the sending wallet.",
      });
      return;
    }

    if (transferredAmount < MIN_USDC) {
      res.status(400).json({
        error: `Transfer too small — minimum is ${(Number(MIN_USDC) / 1e6).toFixed(2)} USDC`,
      });
      return;
    }

    if (transferredAmount > MAX_USDC) {
      res.status(400).json({
        error: `Transfer too large — maximum is ${(Number(MAX_USDC) / 1e6).toFixed(2)} USDC`,
      });
      return;
    }

    // Step 2 — price and calculate ────────────────────────────────────────────
    const nativeRate = await getNativePrice(chain.bandSymbol);
    const nativeWei = calcNativeWei(transferredAmount, nativeRate);

    // Guard: price feed glitch could floor nativeWei to 0 — never send 0
    if (nativeWei === 0n) {
      res.status(503).json({ error: "Calculated payout is zero — price feed issue, please try again" });
      return;
    }

    // Step 3 — check liquidity ────────────────────────────────────────────────
    const destProvider = await getRpcProvider(chain.rpcUrls);
    const liquidity = await destProvider.getBalance(deployerAddress);

    if (liquidity < nativeWei + GAS_RESERVE_WEI) {
      res.status(503).json({
        error: `Insufficient ${chain.symbol} liquidity on ${chain.name}. Available: ${ethers.formatEther(liquidity)} ${chain.symbol}`,
      });
      return;
    }

    // Step 4 — durably reserve the claim before sending. The unique Arc hash
    // constraint makes this atomic across workers and process restarts. A row
    // left in READY state is intentionally resumed from the signed payload:
    // operators can reconcile it against the destination chain before resume.
    const [claim] = await db.insert(refuelPayoutsTable).values({
      id: normalizedHash,
      arcTxHash: normalizedHash,
      destinationChainId: destChainId,
      recipient: recipient.toLowerCase(),
      sender: senderAddress.toLowerCase(),
      usdcAmount: transferredAmount.toString(),
      nativeAmount: nativeWei.toString(),
      status: "READY",
    }).onConflictDoNothing({ target: refuelPayoutsTable.arcTxHash }).returning({ id: refuelPayoutsTable.id });
    if (!claim) {
      res.status(409).json({ error: "This Arc transaction has already been claimed" });
      return;
    }

    // Step 5 — send native gas ────────────────────────────────────────────────
    const state = await resumePayout(normalizedHash, privateKey);
    if (!state) throw new Error("Payout claim disappeared");
    const txHash = state.payoutTxHash;
    const confirmed = state.status === "CONFIRMED";

    req.log.info(
      {
        arcTxHash,
        destChainId,
        recipient,
        nativeWei: nativeWei.toString(),
        fulfillTx: txHash,
      },
      "gasrefuel fulfilled"
    );

    res.status(confirmed ? 200 : 202).json({
      status: confirmed ? "CONFIRMED" : "PENDING",
      fulfillmentTxHash: txHash,
      destChainId,
      destChain: chain.name,
      nativeAmount: nativeWei.toString(),
      nativeAmountFormatted: parseFloat(ethers.formatEther(nativeWei)).toFixed(8),
      nativeSymbol: chain.symbol,
      recipient,
      sender: senderAddress,
      usdcUsed: transferredAmount.toString(),
      usdcUsedFormatted: (Number(transferredAmount) / 1e6).toFixed(6),
      explorerUrl: `${chain.explorerUrl}/tx/${txHash}`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    // A ready/signed row remains durable on every error. Never turn an uncertain
    // broadcast into a second payout; reconciliation can safely resume it.
    const queueError = safeQueueError(err);
    await db.update(refuelPayoutsTable).set({
      lastError: queueError, updatedAt: new Date(),
    }).where(eq(refuelPayoutsTable.id, normalizedHash)).catch((persistError) => {
      req.log.error({ err: safeQueueError(persistError), arcTxHash }, "failed to persist payout error");
    });
    req.log.warn({ arcTxHash, err: queueError }, "gasrefuel claim requires reconciliation");

    req.log.error({ err }, "gasrefuel submit error");

    // Sanitize — never leak raw RPC URLs or internal addresses in the API response.
    let userFacingError: string;
    if (msg.includes("insufficient funds")) {
      userFacingError = "Relayer has insufficient native token balance. Please try again later.";
    } else if (msg.includes("nonce too low")) {
      userFacingError = "Nonce conflict on the relayer — please retry in a moment.";
    } else if (msg.includes("cannot estimate gas") || msg.includes("estimateGas")) {
      userFacingError = "Gas estimation failed for the destination chain. The relayer may be misconfigured.";
    } else if (msg.includes("Arc RPC timeout")) {
      userFacingError = "Arc network timeout — the burn transaction could not be verified. No native gas was sent.";
    } else if (msg.includes("USDC transfer reverted")) {
      userFacingError = "USDC transfer reverted on-chain. Check your balance and allowance.";
    } else {
      // Strip any URL-like substrings before returning a truncated message.
      const sanitized = msg.replace(/https?:\/\/\S+/g, "[rpc]");
      userFacingError = `Fulfillment failed: ${sanitized.slice(0, 150)}`;
    }

    res.status(502).json({ error: userFacingError });
  } finally {
    // Always release the in-flight lock regardless of outcome
    pendingArcTxHashes.delete(normalizedHash);
  }
});

export default router;
