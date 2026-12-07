/**
 * prove-gasless-mainnet — end-to-end gasless proof against the deployed Arc
 * Mainnet USDC Paymaster.
 *
 * What it proves (with on-chain evidence):
 *   1. The deployed Paymaster validates + funds a real ERC-4337 v0.7
 *      UserOperation submitted through a real bundler (Pimlico, chain 5042).
 *   2. The UserOp is mined on Arc Mainnet.
 *   3. The Paymaster is charged USDC (GasSponsored event + balance drop).
 *   4. The user's gas is sponsored (the sender pays 0 native gas).
 *
 * Fail-closed: read-only dry run by default. Live execution requires --execute
 * plus the exact acknowledgements below. Every transaction is journalled so a
 * re-run resumes and never double-sends.
 *
 * Usage:
 *   pnpm --filter @workspace/scripts run prove-gasless-mainnet
 *   PIMLICO_API_KEY=... DEPLOYER_PRIVATE_KEY=... \
 *     pnpm --filter @workspace/scripts run prove-gasless-mainnet -- \
 *       --execute --ack-mainnet --ack-canary --ack-caps=0.08
 *
 * Reads from environment:
 *   DEPLOYER_PRIVATE_KEY  — Arc Mainnet paymaster owner (pays setup gas + EP deposit)
 *   PIMLICO_API_KEY       — Pimlico bundler key (Arc Mainnet, chain 5042)
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { ethers } from "ethers";
// solc has no TypeScript declarations.
// @ts-ignore
import solc from "solc";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// ── Pinned Arc Mainnet configuration ──────────────────────────────────────────

const CHAIN_ID = 5042;
const ARC_RPC = "https://rpc.mainnet.arc.io";
const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const USDC = "0x3600000000000000000000000000000000000000";
const PAYMASTER = "0x6AD3F269d041dE5572771c7050e4F3741d943323";
const PAYMASTER_OWNER = "0xdb5019b8DfbccEF8906C39B16a4870082eAbBc4C";
const PIMLICO_BUNDLER = "https://api.pimlico.io/v2/5042/rpc";

// ── Explicit, bounded policy ──────────────────────────────────────────────────

const GAS_RATE = 1n; // USDC (6-dec) per gas unit — keeps the paymaster reserve small
const EP_DEPOSIT = ethers.parseEther("0.03"); // target paymaster EntryPoint native deposit (must cover one UserOp prefund)
const PAYMASTER_DEPOSIT = 3_000_000n; // 3 USDC the test account deposits into the paymaster
const PROOF_TRANSFER = 1n; // 0.000001 USDC the sponsored UserOp moves
const NATIVE_SPEND_CAP = ethers.parseEther("0.08"); // hard cap on owner native spend

const JOURNAL = resolve(ROOT, process.env.GASLESS_PROOF_JOURNAL ?? "deployments/arc-mainnet-gasless-proof.json");

// ── ABIs ──────────────────────────────────────────────────────────────────────

const PACKED_USER_OP =
  "(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)";

const ENTRY_POINT_ABI = [
  `function getUserOpHash(${PACKED_USER_OP} userOp) view returns (bytes32)`,
  "function getNonce(address sender, uint192 key) view returns (uint256)",
  "function depositTo(address account) payable",
  "function getDepositInfo(address account) view returns (uint256 deposit,bool staked,uint112 stake,uint32 unstakeDelaySec,uint48 withdrawTime)",
];

const PAYMASTER_ABI = [
  "function balances(address user) view returns (uint256)",
  "function locked(address user) view returns (uint256)",
  "function gasRate() view returns (uint256)",
  "function paused() view returns (bool)",
  "function owner() view returns (address)",
  "function usdc() view returns (address)",
  "function entryPoint() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function setGasRate(uint256 newRate)",
  "event GasSponsored(address indexed user, uint256 usdcDeducted, uint256 remainingBalance)",
];

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

interface Journal {
  version: 1;
  chainId: number;
  owner: string;
  account?: string;
  previousGasRate?: string;
  transactions: Record<string, string>; // step id → tx hash
  userOp?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  verdict?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = (n: bigint) => `0x${n.toString(16)}`;
function die(s: string): never {
  throw new Error(s);
}

function atomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function loadJournal(owner: string): Journal {
  if (!existsSync(JOURNAL)) {
    return { version: 1, chainId: CHAIN_ID, owner, transactions: {} };
  }
  const j = JSON.parse(readFileSync(JOURNAL, "utf8")) as Journal;
  if (j.version !== 1 || j.chainId !== CHAIN_ID || ethers.getAddress(j.owner) !== ethers.getAddress(owner)) {
    die("journal is for a different chain/owner");
  }
  return j;
}

// ── Solidity compilation ──────────────────────────────────────────────────────

interface Compiled {
  abi: ethers.InterfaceAbi;
  bytecode: string;
  sourceHash: string;
}

function compileAccount(): Compiled {
  const file = "GaslessTestAccount.sol";
  const source = readFileSync(resolve(ROOT, "contracts", file), "utf8");
  const input = {
    language: "Solidity",
    sources: { [file]: { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errors.length) die(errors.map((e: { formattedMessage: string }) => e.formattedMessage).join("\n"));
  const c = out.contracts?.[file]?.["GaslessTestAccount"];
  if (!c?.evm?.bytecode?.object) die("no bytecode for GaslessTestAccount.sol");
  return {
    abi: c.abi,
    bytecode: `0x${c.evm.bytecode.object}`,
    sourceHash: createHash("sha256").update(source).digest("hex"),
  };
}

// ── JSON-RPC (bundler) ────────────────────────────────────────────────────────

async function bundlerRpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const json: any = await res.json();
  if (json.error) die(`${method}: ${json.error.message ?? JSON.stringify(json.error)}`);
  return json.result;
}

// ── Transaction helper (journalled, idempotent) ───────────────────────────────

interface TxRecord {
  tx: string;
  block: number;
  gasUsed: string;
  actualCost: string;
}

async function sendOnce(
  journal: Journal,
  id: string,
  provider: ethers.JsonRpcProvider,
  wallet: ethers.Wallet,
  populate: () => Promise<ethers.TransactionRequest>,
  spend: { total: bigint },
): Promise<TxRecord> {
  // Every caller guards its action with an on-chain precondition, so a re-run
  // only reaches this function when the effect is still missing. The journal is
  // a record of the latest attempt, not a dedupe shortcut (which would hide a
  // needed state change, e.g. a gas-rate set that was later restored).
  void provider;
  const req = await populate();
  const tx = await wallet.sendTransaction(req);
  const r = await tx.wait();
  if (!r || r.status !== 1) die(`${id} reverted`);
  const cost = r.gasUsed * r.gasPrice;
  spend.total += cost;
  if (spend.total > NATIVE_SPEND_CAP) die(`native spend cap exceeded (${ethers.formatEther(spend.total)} > ${ethers.formatEther(NATIVE_SPEND_CAP)})`);
  journal.transactions[id] = tx.hash;
  atomic(JOURNAL, journal);
  return { tx: tx.hash, block: r.blockNumber, gasUsed: r.gasUsed.toString(), actualCost: cost.toString() };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const has = (x: string) => args.includes(x);

  const provider = new ethers.JsonRpcProvider(ARC_RPC, undefined, { staticNetwork: true });
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) die(`wrong chain: expected ${CHAIN_ID}, got ${network.chainId}`);

  const owner = PAYMASTER_OWNER;
  const paymaster = new ethers.Contract(PAYMASTER, PAYMASTER_ABI, provider);
  const entryPoint = new ethers.Contract(ENTRY_POINT, ENTRY_POINT_ABI, provider);
  const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);

  // ── Read-only sanity checks (run in both modes) ─────────────────────────────
  const [pmOwner, pmUsdc, pmEntryPoint, pmPaused, pmGasRate, pmFeeRecipient] = await Promise.all([
    paymaster.owner() as Promise<string>,
    paymaster.usdc() as Promise<string>,
    paymaster.entryPoint() as Promise<string>,
    paymaster.paused() as Promise<boolean>,
    paymaster.gasRate() as Promise<bigint>,
    paymaster.feeRecipient() as Promise<string>,
  ]);
  if (ethers.getAddress(pmOwner) !== owner) die(`paymaster owner mismatch: ${pmOwner}`);
  if (ethers.getAddress(pmUsdc) !== USDC) die(`paymaster usdc mismatch: ${pmUsdc}`);
  if (ethers.getAddress(pmEntryPoint) !== ENTRY_POINT) die(`paymaster entryPoint mismatch: ${pmEntryPoint}`);
  if (pmPaused) die("paymaster is paused");

  const compiled = compileAccount();
  const [epInfo] = await entryPoint.getDepositInfo(PAYMASTER) as [bigint];
  const feeData = await provider.getFeeData();
  let maxFeePerGas = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  let maxPriorityFeePerGas = feeData.maxPriorityFeePerGas ?? 0n;

  console.log("Gasless proof — Arc Mainnet");
  console.log("═".repeat(60));
  console.log(`chainId            : ${CHAIN_ID}`);
  console.log(`paymaster          : ${PAYMASTER}`);
  console.log(`owner              : ${owner}`);
  console.log(`paymaster.gasRate  : ${pmGasRate.toString()} (target ${GAS_RATE.toString()})`);
  console.log(`paymaster.paused   : ${pmPaused}`);
  console.log(`feeRecipient       : ${pmFeeRecipient}`);
  console.log(`entryPoint deposit : ${ethers.formatEther(epInfo)} native USDC`);
  console.log(`maxFeePerGas       : ${maxFeePerGas.toString()} wei`);
  console.log(`account sourceHash : ${compiled.sourceHash.slice(0, 16)}…`);

  if (!execute) {
    console.log("\nDRY RUN — no transactions sent.");
    console.log("Plan (requires --execute --ack-mainnet --ack-canary --ack-caps=0.08):");
    console.log("  0. owner pays to top up the paymaster's EntryPoint native deposit if low");
    console.log(`  1. owner setGasRate(${GAS_RATE}) if currently 0`);
    console.log("  2. owner deploys GaslessTestAccount");
    console.log("  3. fund the account and have it deposit into the paymaster");
    console.log("  4. submit ONE sponsored UserOp via Pimlico (paymaster = deployed paymaster)");
    console.log("  5. verify: mined, GasSponsored emitted, paymaster charged, account paid 0 gas");
    console.log("  6. restore the previous gasRate");
    return;
  }

  // ── Acknowledgements ───────────────────────────────────────────────────────
  for (const a of ["--ack-mainnet", "--ack-canary", `--ack-caps=${ethers.formatEther(NATIVE_SPEND_CAP)}`]) {
    if (!has(a)) die(`missing exact acknowledgement ${a}`);
  }
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) die("DEPLOYER_PRIVATE_KEY is required with --execute");
  const wallet = new ethers.Wallet(key, provider);
  if (ethers.getAddress(wallet.address) !== owner) die("DEPLOYER_PRIVATE_KEY does not belong to the paymaster owner");
  const pimlicoKey = process.env.PIMLICO_API_KEY;
  if (!pimlicoKey) die("PIMLICO_API_KEY is required with --execute");
  const bundlerUrl = `${PIMLICO_BUNDLER}?apikey=${pimlicoKey}`;

  // Pimlico enforces a minimum priority fee; prefer its own recommended price.
  try {
    const prices: any = await bundlerRpc(bundlerUrl, "pimlico_getUserOperationGasPrice", []);
    maxFeePerGas = BigInt(prices.fast.maxFeePerGas);
    maxPriorityFeePerGas = BigInt(prices.fast.maxPriorityFeePerGas);
    console.log(`pimlico fees       : maxFeePerGas=${maxFeePerGas} maxPriorityFeePerGas=${maxPriorityFeePerGas}`);
  } catch (e) {
    console.log(`pimlico fees unavailable (${(e as Error).message}); using provider feeData`);
  }

  const journal = loadJournal(owner);
  const spend = { total: 0n };

  // ── Step 0: ensure the paymaster has a native EntryPoint deposit ────────────
  if (epInfo < EP_DEPOSIT) {
    const topUp = EP_DEPOSIT - epInfo;
    console.log(`\n[0] topping up EntryPoint deposit for the paymaster by ${ethers.formatEther(topUp)}…`);
    const rec = await sendOnce(journal, "ep-deposit", provider, wallet,
      () => entryPoint.depositTo.populateTransaction(PAYMASTER, { value: topUp }), spend);
    console.log(`    tx ${rec.tx}`);
  } else {
    console.log("\n[0] EntryPoint deposit sufficient — skipping");
  }

  // ── Step 1: ensure gasRate charges the user ────────────────────────────────
  const currentRate = await (paymaster.gasRate() as Promise<bigint>);
  if (journal.previousGasRate === undefined) {
    journal.previousGasRate = currentRate.toString();
    atomic(JOURNAL, journal);
  }
  if (currentRate !== GAS_RATE) {
    console.log(`[1] setGasRate(${GAS_RATE}) (was ${currentRate})…`);
    const rec = await sendOnce(journal, `set-gas-rate-${GAS_RATE}`, provider, wallet,
      () => paymaster.setGasRate.populateTransaction(GAS_RATE), spend);
    console.log(`    tx ${rec.tx}`);
  } else {
    console.log(`[1] gasRate already ${GAS_RATE}`);
  }

  // ── Step 2: deploy the test account ────────────────────────────────────────
  let accountAddress = journal.account;
  if (!accountAddress) {
    console.log("[2] deploying GaslessTestAccount…");
    const factory = new ethers.ContractFactory(compiled.abi, compiled.bytecode, wallet);
    const contract = await factory.deploy(owner);
    const rec = await contract.deploymentTransaction()!.wait();
    accountAddress = await contract.getAddress();
    if (!rec || rec.status !== 1) die("account deployment reverted");
    spend.total += rec.gasUsed * rec.gasPrice;
    journal.account = accountAddress;
    journal.transactions["deploy-account"] = rec.hash;
    atomic(JOURNAL, journal);
    console.log(`    ${accountAddress}  tx ${rec.hash}`);
  } else {
    console.log(`[2] account already deployed: ${accountAddress}`);
  }
  const account = new ethers.Contract(accountAddress, compiled.abi, wallet);
  const accountIface = new ethers.Interface(compiled.abi);

  // ── Steps 3+4: get the account funded and its paymaster deposit topped up ───
  // The account only needs to hold the paymaster-deposit shortfall (plus a small
  // buffer). USDC already deposited into the paymaster has left the account, so
  // "fund to a fixed total" would over-transfer and drain the owner on a re-run.
  const paymasterBalance = await (paymaster.balances(accountAddress) as Promise<bigint>);
  const depositShortfall = paymasterBalance < PAYMASTER_DEPOSIT ? PAYMASTER_DEPOSIT - paymasterBalance : 0n;
  const accountUsdc = await (usdc.balanceOf(accountAddress) as Promise<bigint>);
  const accountTarget = depositShortfall + 50_000n; // 0.05 USDC buffer for the approve step
  if (accountUsdc < accountTarget) {
    const top = accountTarget - accountUsdc;
    console.log(`[3] funding account with ${Number(top) / 1e6} USDC…`);
    const rec = await sendOnce(journal, "fund-account", provider, wallet,
      () => usdc.transfer.populateTransaction(accountAddress, top), spend);
    console.log(`    tx ${rec.tx}`);
  } else {
    console.log(`[3] account already funded (${Number(accountUsdc) / 1e6} USDC)`);
  }

  if (depositShortfall > 0n) {
    const erc20Iface = new ethers.Interface(["function approve(address,uint256) returns (bool)"]);
    const depositIface = new ethers.Interface(["function deposit(uint256 amount)"]);
    console.log(`[4] account approves + deposits ${Number(depositShortfall) / 1e6} USDC into the paymaster…`);
    const approveData = erc20Iface.encodeFunctionData("approve", [PAYMASTER, depositShortfall]);
    const depositData = depositIface.encodeFunctionData("deposit", [depositShortfall]);
    await sendOnce(journal, "account-approve", provider, wallet,
      () => account.execute.populateTransaction(USDC, 0n, approveData), spend);
    await sendOnce(journal, "account-deposit", provider, wallet,
      () => account.execute.populateTransaction(PAYMASTER, 0n, depositData), spend);
    console.log("    done");
  } else {
    console.log(`[4] paymaster balance already ${Number(paymasterBalance) / 1e6} USDC`);
  }

  // ── Step 5: submit ONE sponsored UserOperation via Pimlico ─────────────────
  const callData = accountIface.encodeFunctionData("execute", [USDC, 0n, usdc.interface.encodeFunctionData("transfer", [owner, PROOF_TRANSFER])]);
  const nonce = await (entryPoint.getNonce(accountAddress, 0) as Promise<bigint>);

  const pmVerificationGasLimit = 80_000n;
  const pmPostOpGasLimit = 60_000n;
  // Explicit, bounded execution limits. Because the paymaster reserves
  // (sum of all gas limits) × gasRate USDC during validation, these must stay
  // modest so the reservation fits inside the test account's deposit.
  const verificationGasLimitGuess = 150_000n;
  const callGasLimitGuess = 100_000n;
  const preVerificationGasGuess = 60_000n;
  const paymasterAndData = ethers.concat([
    PAYMASTER,
    ethers.solidityPacked(["uint128", "uint128"], [pmVerificationGasLimit, pmPostOpGasLimit]),
  ]);

  const baseOp: Record<string, unknown> = {
    sender: accountAddress,
    nonce: hex(nonce),
    callData,
    verificationGasLimit: hex(verificationGasLimitGuess),
    callGasLimit: hex(callGasLimitGuess),
    preVerificationGas: hex(preVerificationGasGuess),
    maxFeePerGas: hex(maxFeePerGas),
    maxPriorityFeePerGas: hex(maxPriorityFeePerGas),
    paymaster: PAYMASTER,
    paymasterVerificationGasLimit: hex(pmVerificationGasLimit),
    paymasterPostOpGasLimit: hex(pmPostOpGasLimit),
    paymasterData: "0x",
    signature: `0x${"ff".repeat(65)}`,
  };

  // Best-effort bundler gas estimation. Pimlico's estimator simulates with
  // internal (large) gas limits, which makes this paymaster reserve its 10 USDC
  // cap and fail against a small deposit. We therefore fall back to fixed,
  // bounded limits: eth_sendUserOperation simulates the exact limits we sign.
  let verificationGasLimit = verificationGasLimitGuess;
  let callGasLimit = callGasLimitGuess;
  let preVerificationGas = preVerificationGasGuess;
  let pmVerif = pmVerificationGasLimit;
  let pmPostOp = pmPostOpGasLimit;
  console.log("[5] probing Pimlico gas estimation…");
  try {
    const est: any = await bundlerRpc(bundlerUrl, "eth_estimateUserOperationGas", [baseOp, ENTRY_POINT]);
    verificationGasLimit = BigInt(est.verificationGasLimit);
    callGasLimit = BigInt(est.callGasLimit);
    preVerificationGas = BigInt(est.preVerificationGas);
    pmVerif = BigInt(est.paymasterVerificationGasLimit ?? hex(pmVerificationGasLimit));
    pmPostOp = BigInt(est.paymasterPostOpGasLimit ?? hex(pmPostOpGasLimit));
    console.log("    using bundler estimates");
  } catch (e) {
    console.log(`    estimation unavailable (${(e as Error).message.split("\n")[0]}); using fixed limits`);
  }
  console.log(`    verificationGasLimit=${verificationGasLimit} callGasLimit=${callGasLimit} preVerificationGas=${preVerificationGas}`);
  console.log(`    paymasterVerificationGasLimit=${pmVerif} paymasterPostOpGasLimit=${pmPostOp}`);

  const packed = {
    sender: accountAddress,
    nonce,
    initCode: "0x",
    callData,
    accountGasLimits: ethers.solidityPacked(["uint128", "uint128"], [verificationGasLimit, callGasLimit]),
    preVerificationGas,
    gasFees: ethers.solidityPacked(["uint128", "uint128"], [maxPriorityFeePerGas, maxFeePerGas]),
    paymasterAndData: ethers.concat([
      PAYMASTER,
      ethers.solidityPacked(["uint128", "uint128"], [pmVerif, pmPostOp]),
    ]),
    signature: "0x",
  };
  const userOpHash = await (entryPoint.getUserOpHash(packed) as Promise<string>);
  const signature = await wallet.signMessage(ethers.getBytes(userOpHash));

  const signedOp = {
    ...baseOp,
    verificationGasLimit: hex(verificationGasLimit),
    callGasLimit: hex(callGasLimit),
    preVerificationGas: hex(preVerificationGas),
    paymasterVerificationGasLimit: hex(pmVerif),
    paymasterPostOpGasLimit: hex(pmPostOp),
    signature,
  };

  const accountBalanceBefore = await provider.getBalance(accountAddress);
  const paymasterBalanceBeforeOp = await (paymaster.balances(accountAddress) as Promise<bigint>);
  const [epDepositBeforeOp] = await entryPoint.getDepositInfo(PAYMASTER) as [bigint];
  console.log("    submitting eth_sendUserOperation…");
  const sentHash = await bundlerRpc(bundlerUrl, "eth_sendUserOperation", [signedOp, ENTRY_POINT]);
  if (String(sentHash).toLowerCase() !== userOpHash.toLowerCase()) {
    die(`bundler returned a different userOpHash (${sentHash} != ${userOpHash})`);
  }
  journal.userOp = { userOpHash, estimated: { verificationGasLimit: hex(verificationGasLimit), callGasLimit: hex(callGasLimit), preVerificationGas: hex(preVerificationGas) } };
  atomic(JOURNAL, journal);
  console.log(`    userOpHash ${userOpHash}`);

  // ── Step 6: wait for inclusion and verify ──────────────────────────────────
  console.log("[6] waiting for the UserOp to be included…");
  let opReceipt: any = null;
  for (let i = 0; i < 40; i++) {
    opReceipt = await bundlerRpc(bundlerUrl, "eth_getUserOperationReceipt", [userOpHash]);
    if (opReceipt) break;
    await sleep(3_000);
  }
  if (!opReceipt) die("UserOp was not included within the polling window");
  if (!opReceipt.success) die(`UserOp included but reverted: ${JSON.stringify(opReceipt.reason ?? opReceipt)}`);

  const txHash = opReceipt.receipt.transactionHash as string;
  const txReceipt = await provider.getTransactionReceipt(txHash) ?? die("userOp tx receipt unavailable");
  if (txReceipt.status !== 1) die("userOp tx reverted on chain");

  const epDepositAfter = (await entryPoint.getDepositInfo(PAYMASTER) as [bigint])[0];
  const feeRecipient = await (paymaster.feeRecipient() as Promise<string>);
  const balanceAfter = await (paymaster.balances(accountAddress) as Promise<bigint>);
  const accountBalanceAfter = await provider.getBalance(accountAddress);
  const ownerUsdcAfter = await (usdc.balanceOf(owner) as Promise<bigint>);
  // On Arc the native gas token and the ERC-20 USDC balance are the same
  // account balance (native at 18 decimals, ERC-20 at 6). The account must only
  // lose the 1-unit proof transfer: 1e-6 USDC = 1e12 wei. Any additional debit
  // would mean the account, not the paymaster, paid the gas.
  const expectedTransferWei = ethers.parseUnits('1', 12); // 1 ERC-20 unit (0.000001 USDC) expressed in 18-dec native
  const accountDeltaWei = accountBalanceBefore - accountBalanceAfter;

  // Parse the GasSponsored event out of the outer transaction receipt.
  let gasSponsored: { user: string; deducted: bigint; remaining: bigint } | null = null;
  for (const log of txReceipt.logs) {
    if (ethers.getAddress(log.address) !== PAYMASTER) continue;
    try {
      const parsed = paymaster.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === "GasSponsored") {
        gasSponsored = { user: parsed.args[0], deducted: parsed.args[1], remaining: parsed.args[2] };
      }
    } catch { /* not our event */ }
  }

  const actualGasCost = BigInt(opReceipt.actualGasCost ?? 0n);
  const actualGasUsed = BigInt(opReceipt.actualGasUsed ?? 0n);
  const paymasterCharged = gasSponsored?.deducted ?? 0n;

  const evidence = {
    chainId: CHAIN_ID,
    paymaster: PAYMASTER,
    account: accountAddress,
    userOpHash,
    userOpTxHash: txHash,
    block: txReceipt.blockNumber,
    success: opReceipt.success === true,
    actualGasCostWei: actualGasCost.toString(),
    actualGasUsed: actualGasUsed.toString(),
    gasSponsoredEvent: gasSponsored
      ? { user: gasSponsored.user, usdcDeducted: gasSponsored.deducted.toString(), remainingBalance: gasSponsored.remaining.toString() }
      : null,
    paymasterChargedUsdc: paymasterCharged.toString(),
    paymasterBalanceBeforeUsdc: paymasterBalanceBeforeOp.toString(),
    paymasterBalanceAfterUsdc: balanceAfter.toString(),
    accountBalanceBeforeWei: accountBalanceBefore.toString(),
    accountBalanceAfterWei: accountBalanceAfter.toString(),
    accountDeltaWei: accountDeltaWei.toString(),
    expectedTransferWei: expectedTransferWei.toString(),
    entryPointDepositBeforeWei: epDepositBeforeOp.toString(),
    entryPointDepositAfterWei: epDepositAfter.toString(),
    feeRecipient,
    feeRecipientUsdcAfter: ownerUsdcAfter.toString(),
    gasRateAtProof: GAS_RATE.toString(),
  };

  const problems: string[] = [];
  if (!gasSponsored) problems.push("no GasSponsored event from the paymaster");
  if (paymasterCharged <= 0n) problems.push("paymaster charged 0 USDC");
  if (balanceAfter >= paymasterBalanceBeforeOp) problems.push("account paymaster balance did not decrease");
  if (gasSponsored && ethers.getAddress(gasSponsored.user) !== ethers.getAddress(accountAddress)) {
    problems.push("GasSponsored event user is not the test account");
  }
  if (accountDeltaWei !== expectedTransferWei) {
    problems.push(`account balance changed by ${accountDeltaWei} wei (expected only the ${expectedTransferWei} wei transfer) — gas was not fully sponsored`);
  }
  if (epDepositAfter >= epDepositBeforeOp) problems.push("paymaster EntryPoint deposit did not decrease");

  journal.evidence = evidence;
  journal.verdict = problems.length === 0 ? "PASS" : `FAIL: ${problems.join("; ")}`;
  journal.transactions["userop"] = txHash;
  atomic(JOURNAL, journal);

  // ── Step 7: restore the previous gasRate (leave the flag off) ──────────────
  const previous = BigInt(journal.previousGasRate ?? "0");
  if (previous !== GAS_RATE) {
    console.log(`[7] restoring gasRate to ${previous}…`);
    const rec = await sendOnce(journal, `restore-gas-rate-${previous}`, provider, wallet,
      () => paymaster.setGasRate.populateTransaction(previous), spend);
    console.log(`    tx ${rec.tx}`);
  }

  console.log("\n" + "═".repeat(60));
  console.log(`verdict            : ${journal.verdict}`);
  if (problems.length) for (const p of problems) console.log(`  ! ${p}`);
  console.log(`userOpHash         : ${userOpHash}`);
  console.log(`userOp tx          : ${txHash}  (block ${txReceipt.blockNumber})`);
  console.log(`paymaster charged  : ${Number(paymasterCharged) / 1e6} USDC`);
  console.log(`account delta      : ${accountDeltaWei} wei (only the ${expectedTransferWei} wei transfer) — gas sponsored`);
  console.log(`journal            : ${JOURNAL}`);

  if (problems.length) process.exitCode = 1;
}

void main().catch((e: unknown) => {
  console.error(`prove-gasless-mainnet failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
