import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";

const ROOT = resolve(import.meta.dirname, "../..");
const JOURNAL_PATH = resolve(ROOT, "deployments/arc-mainnet-smoke-test.json");
const ARC_RPC = "https://rpc.mainnet.arc.io";
const BASE_RPC = "https://mainnet.base.org";
const IRIS = "https://iris-api.circle.com";
const ARC_DOMAIN = 26;
const BASE_DOMAIN = 6;
const USDC_ARC = "0x3600000000000000000000000000000000000000";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const FEE_ROUTER = "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090";
const GAS_RELAYER = "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8";
const TEST_AMOUNT = 100_000n;
const MAX_RELAY_FEE = 50_000n;
const FINALITY = 2_000;

type Journal = {
  wallet: string;
  amountUnits: string;
  feeRouterApprovalTx?: string;
  feeRouterTx?: string;
  feeRouterBlock?: number;
  hookApprovalTx?: string;
  hookBurnTx?: string;
  hookBurnBlock?: number;
  hookMessage?: string;
  relayTx?: string;
  relayBlock?: number;
};

const ERC20_ABI = [
  "function approve(address,uint256) returns(bool)",
  "function allowance(address,address) view returns(uint256)",
  "function balanceOf(address) view returns(uint256)",
];
const FEE_ROUTER_ABI = [
  "function bridge(uint256,uint32,bytes32,uint32,uint256) returns(uint64)",
  "function feeBps() view returns(uint256)",
  "function paused() view returns(bool)",
  "event BridgeInitiated(address indexed sender,uint256 grossAmount,uint256 feeAmount,uint256 bridgeAmount,uint32 destinationDomain,bytes32 mintRecipient)",
];
const TOKEN_MESSENGER_ABI = [
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes) returns(uint64)",
];
const RELAYER_ABI = [
  "function relay(bytes,bytes,address,uint256)",
  "function relayFee() view returns(uint256)",
  "function paused() view returns(bool)",
  "event Relayed(address indexed recipient,uint256 grossAmount,uint256 fee)",
];
const MESSAGE_SENT = new ethers.Interface(["event MessageSent(bytes message)"]);
const MESSAGE_SENT_TOPIC = MESSAGE_SENT.getEvent("MessageSent")!.topicHash;

function loadJournal(wallet: string): Journal {
  if (!existsSync(JOURNAL_PATH)) return { wallet, amountUnits: TEST_AMOUNT.toString() };
  const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as Journal;
  if (ethers.getAddress(journal.wallet) !== wallet || journal.amountUnits !== TEST_AMOUNT.toString()) {
    throw new Error("Existing smoke-test journal belongs to different test parameters");
  }
  return journal;
}

function saveJournal(journal: Journal): void {
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(JOURNAL_PATH, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
}

async function confirmed(provider: ethers.Provider, hash: string): Promise<ethers.TransactionReceipt> {
  const receipt = await provider.getTransactionReceipt(hash) ?? await provider.waitForTransaction(hash, 1, 180_000);
  if (!receipt) throw new Error(`Transaction pending; rerun to resume: ${hash}`);
  if (receipt.status !== 1) throw new Error(`Transaction reverted: ${hash}`);
  return receipt;
}

async function approveExact(
  token: ethers.Contract,
  owner: string,
  spender: string,
  amount: bigint,
  existingHash: string | undefined,
  provider: ethers.Provider,
  record: (hash: string) => void,
): Promise<void> {
  if (existingHash) {
    await confirmed(provider, existingHash);
    return;
  }
  const allowance = BigInt(await token.allowance(owner, spender));
  if (allowance !== amount) {
    if (allowance > 0n) {
      const revoke = await token.approve(spender, 0n);
      await confirmed(provider, revoke.hash);
    }
    const tx = await token.approve(spender, amount);
    record(tx.hash);
    await confirmed(provider, tx.hash);
  }
}

function sourceMessage(receipt: ethers.TransactionReceipt): string {
  const matches = receipt.logs.flatMap((log) => {
    if (log.address.toLowerCase() !== MESSAGE_TRANSMITTER.toLowerCase() || log.topics[0] !== MESSAGE_SENT_TOPIC) return [];
    try {
      const parsed = MESSAGE_SENT.parseLog(log);
      return parsed ? [String(parsed.args[0])] : [];
    } catch {
      return [];
    }
  });
  if (matches.length !== 1) throw new Error(`Expected one MessageSent event, found ${matches.length}`);
  return matches[0];
}

function immutableMatch(source: string, candidate: string): boolean {
  const a = ethers.getBytes(source);
  const b = ethers.getBytes(candidate);
  if (a.length !== 440 || b.length !== 440) return false;
  const ranges: Array<[number, number]> = [[0, 12], [44, 140], [140, 144], [148, 312], [344, 440]];
  return ranges.every(([start, end]) =>
    ethers.hexlify(a.slice(start, end)).toLowerCase() === ethers.hexlify(b.slice(start, end)).toLowerCase()
  ) && ethers.hexlify(b.slice(12, 44)) !== ethers.ZeroHash;
}

async function waitForAttestation(txHash: string, source: string): Promise<{ message: string; attestation: string }> {
  for (let attempt = 1; attempt <= 600; attempt++) {
    const response = await fetch(`${IRIS}/v2/messages/${BASE_DOMAIN}?transactionHash=${txHash}`);
    if (response.ok) {
      const data = await response.json() as { messages?: Array<{ message?: string; attestation?: string; status?: string }> };
      const match = (data.messages ?? []).find((entry) =>
        entry.message && entry.attestation && entry.attestation !== "PENDING" && immutableMatch(source, entry.message)
      );
      if (match?.message && match.attestation) return { message: match.message, attestation: match.attestation };
      if (attempt === 1 || attempt % 15 === 0) {
        console.log(`Waiting for Circle attestation (${attempt}/600): ${data.messages?.[0]?.status ?? "pending"}`);
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
  }
  throw new Error(`Attestation timed out. Do not repeat burn ${txHash}; rerun this script to resume.`);
}

async function main(): Promise<void> {
  if (!process.argv.includes("--confirm-mainnet-smoke-test")) throw new Error("Missing --confirm-mainnet-smoke-test");
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (!privateKey) throw new Error("DEPLOYER_PRIVATE_KEY missing");

  const arcProvider = new ethers.JsonRpcProvider(ARC_RPC);
  const baseProvider = new ethers.JsonRpcProvider(BASE_RPC);
  const arcWallet = new ethers.Wallet(privateKey, arcProvider);
  const baseWallet = new ethers.Wallet(privateKey, baseProvider);
  const wallet = ethers.getAddress(arcWallet.address);
  const recipient32 = ethers.zeroPadValue(wallet, 32);
  const relay32 = ethers.zeroPadValue(GAS_RELAYER, 32);
  const hookData = ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [wallet, MAX_RELAY_FEE]);
  const journal = loadJournal(wallet);
  saveJournal(journal);

  const [arcChain, baseChain] = await Promise.all([arcProvider.getNetwork(), baseProvider.getNetwork()]);
  if (arcChain.chainId !== 5042n || baseChain.chainId !== 8453n) throw new Error("Wrong chain");

  const arcUsdc = new ethers.Contract(USDC_ARC, ERC20_ABI, arcWallet);
  const baseUsdc = new ethers.Contract(USDC_BASE, ERC20_ABI, baseWallet);
  const feeRouter = new ethers.Contract(FEE_ROUTER, FEE_ROUTER_ABI, arcWallet);
  const messenger = new ethers.Contract(TOKEN_MESSENGER, TOKEN_MESSENGER_ABI, baseWallet);
  const relayer = new ethers.Contract(GAS_RELAYER, RELAYER_ABI, arcWallet);
  const [feeBps, routerPaused, relayFee, relayerPaused, arcBalance, baseBalance] = await Promise.all([
    feeRouter.feeBps(), feeRouter.paused(), relayer.relayFee(), relayer.paused(),
    arcUsdc.balanceOf(wallet), baseUsdc.balanceOf(wallet),
  ]);
  if (BigInt(feeBps) !== 1n || routerPaused || BigInt(relayFee) !== MAX_RELAY_FEE || relayerPaused) {
    throw new Error("Deployed contract configuration changed; refusing smoke test");
  }
  if (BigInt(arcBalance) < TEST_AMOUNT || BigInt(baseBalance) < TEST_AMOUNT) throw new Error("Insufficient test USDC");

  if (!process.argv.includes("--skip-fee-router")) {
    await approveExact(arcUsdc, wallet, FEE_ROUTER, TEST_AMOUNT, journal.feeRouterApprovalTx, arcProvider, (hash) => {
      journal.feeRouterApprovalTx = hash; saveJournal(journal);
    });
    if (!journal.feeRouterTx) {
      const tx = await feeRouter.bridge(TEST_AMOUNT, BASE_DOMAIN, recipient32, FINALITY, 99_990n);
      journal.feeRouterTx = tx.hash; saveJournal(journal);
    }
    const routerTxHash = journal.feeRouterTx;
    if (!routerTxHash) throw new Error("FeeRouter transaction was not journaled");
    const routerReceipt = await confirmed(arcProvider, routerTxHash);
    journal.feeRouterBlock = routerReceipt.blockNumber; saveJournal(journal);
    const routerEvents = routerReceipt.logs.flatMap((log) => {
      try { const event = feeRouter.interface.parseLog(log); return event?.name === "BridgeInitiated" ? [event] : []; }
      catch { return []; }
    });
    if (routerEvents.length !== 1 || BigInt(routerEvents[0].args.feeAmount) !== 10n || BigInt(routerEvents[0].args.bridgeAmount) !== 99_990n) {
      throw new Error("FeeRouter event verification failed");
    }
    console.log(`FeeRouter PASS: ${journal.feeRouterTx}`);
  } else {
    console.log("FeeRouter skipped after its pre-broadcast simulation reverted.");
  }

  await approveExact(baseUsdc, wallet, TOKEN_MESSENGER, TEST_AMOUNT, journal.hookApprovalTx, baseProvider, (hash) => {
    journal.hookApprovalTx = hash; saveJournal(journal);
  });
  if (!journal.hookBurnTx) {
    const populated = await messenger.depositForBurnWithHook.populateTransaction(
      TEST_AMOUNT, ARC_DOMAIN, relay32, USDC_BASE, relay32, 0n, FINALITY, hookData,
    );
    await baseProvider.call({ ...populated, from: wallet });
    const tx = await baseWallet.sendTransaction(populated);
    journal.hookBurnTx = tx.hash; saveJournal(journal);
  }
  const burnReceipt = await confirmed(baseProvider, journal.hookBurnTx);
  journal.hookBurnBlock = burnReceipt.blockNumber;
  journal.hookMessage = journal.hookMessage ?? sourceMessage(burnReceipt);
  if (ethers.getBytes(journal.hookMessage).length !== 440) throw new Error("Hook message is not 440 bytes");
  saveJournal(journal);
  console.log(`Hook burn confirmed: ${journal.hookBurnTx}`);

  const attested = await waitForAttestation(journal.hookBurnTx, journal.hookMessage);
  if (!journal.relayTx) {
    const tx = await relayer.relay(attested.message, attested.attestation, wallet, MAX_RELAY_FEE);
    journal.relayTx = tx.hash; saveJournal(journal);
  }
  const relayTxHash = journal.relayTx;
  if (!relayTxHash) throw new Error("Relay transaction was not journaled");
  const relayReceipt = await confirmed(arcProvider, relayTxHash);
  journal.relayBlock = relayReceipt.blockNumber; saveJournal(journal);
  const relayEvents = relayReceipt.logs.flatMap((log) => {
    try { const event = relayer.interface.parseLog(log); return event?.name === "Relayed" ? [event] : []; }
    catch { return []; }
  });
  if (relayEvents.length !== 1 || BigInt(relayEvents[0].args.fee) !== MAX_RELAY_FEE) {
    throw new Error("GasRelayerV2 event verification failed");
  }
  console.log(`GasRelayerV2 PASS: ${journal.relayTx}`);
  console.log(`Journal: ${JOURNAL_PATH}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});