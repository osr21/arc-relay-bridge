import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";

const ROOT = resolve(import.meta.dirname, "../..");
const JOURNAL = resolve(ROOT, process.env.ARC_TEST_JOURNAL ?? "deployments/arc-mainnet-full-test.json");
const ARC_RPC = "https://rpc.mainnet.arc.io";
const CHAIN_ID = 5042n;
const ARC_DOMAIN = 26;
const BASE_DOMAIN = 6;
const USDC = "0x3600000000000000000000000000000000000000";
const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const BASE_RELAY = "0xD9829BcF70b814b8d0e746e383aBD5e3B512E620";
const ARC_LAUNCH_BASE_RELAY = "0x357D7B7E64A2C5F9C525a5a2DB40A4243C7E89F2";
const AMOUNT = 100_000n; // 0.10 USDC
const RELAY_FEE = 50_000n;
const FINALITY = 2_000;

const TARGETS = {
  feeRouterNew: "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090",
  feeRouterLaunch: "0xb992434D77F1D7c7d235e1caa04b713A9ADeAAcc",
  relayCorrected: "0x64D160b7E91e78e52dFc0e8829640E32A919164C",
  relayLaunch: "0xD52a7dd875821757440501afFC24Cf2623259AD8",
  gasRelayerV2Simple: "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8",
  paymaster: "0x6AD3F269d041dE5572771c7050e4F3741d943323",
} as const;

const ERC20 = [
  "function approve(address,uint256) returns(bool)",
  "function allowance(address,address) view returns(uint256)",
  "function balanceOf(address) view returns(uint256)",
];
const FEE_ROUTER = [
  "function bridge(uint256,uint32,bytes32,uint32,uint256) returns(uint64)",
  "function paused() view returns(bool)",
  "function feeBps() view returns(uint256)",
  "event BridgeInitiated(address indexed sender,uint256 grossAmount,uint256 feeAmount,uint256 bridgeAmount,uint32 destinationDomain,bytes32 mintRecipient)",
];
const RELAY = [
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,uint256,uint256,uint32)",
  "function paused() view returns(bool)",
  "function counterpartRelay() view returns(bytes32)",
  "function relayFee() view returns(uint256)",
  "event Paused()",
  "event Unpaused()",
];
const ADMIN = ["function pause()", "function unpause()", "function paused() view returns(bool)", "event Paused()", "event Unpaused()"];
const MSG_SENT = new ethers.Interface(["event MessageSent(bytes message)"]);
const MSG_TOPIC = MSG_SENT.getEvent("MessageSent")!.topicHash;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Result = Record<string, unknown>;

function loadJournal(wallet: string): any {
  if (!existsSync(JOURNAL)) return { wallet, chainId: Number(CHAIN_ID), results: [], transactions: [] };
  const j = JSON.parse(readFileSync(JOURNAL, "utf8"));
  if (ethers.getAddress(j.wallet) !== wallet) throw new Error("Journal wallet mismatch");
  return j;
}

function save(j: any) {
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(JOURNAL, `${JSON.stringify(j, null, 2)}\n`, "utf8");
}

async function main() {
  const broadcast = process.argv.includes("--broadcast");
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (!privateKey) throw new Error("DEPLOYER_PRIVATE_KEY missing");
  const provider = new ethers.JsonRpcProvider(ARC_RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) throw new Error(`Wrong chain ${network.chainId}`);
  const wallet = new ethers.Wallet(privateKey, provider);
  const me = ethers.getAddress(wallet.address);
  const me32 = ethers.zeroPadValue(me, 32);
  const journal = loadJournal(me);
  console.log(`mode=${broadcast ? "BROADCAST" : "SIMULATE"} wallet=${me}`);

  const usdc = new ethers.Contract(USDC, ERC20, wallet);
  const results: Result[] = [];
  const record = (r: Result) => { results.push(r); console.log(JSON.stringify(r)); };

  async function send(desc: string, populate: () => Promise<any>): Promise<{ tx: string; block: number }> {
    const req = await populate();
    const tx = await wallet.sendTransaction(req);
    await sleep(300);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${desc} reverted`);
    return { tx: tx.hash, block: receipt.blockNumber };
  }

  async function ensureAllowance(spender: string, amount: bigint) {
    const current = BigInt(await usdc.allowance(me, spender));
    if (current === amount) return null;
    if (current > 0n) await send("revoke", () => usdc.approve.populateTransaction(spender, 0n));
    const { tx } = await send("approve", () => usdc.approve.populateTransaction(spender, amount));
    return tx;
  }

  async function simulate(to: string, data: string): Promise<{ ok: boolean; reason?: string }> {
    try { await provider.call({ from: me, to, data }); return { ok: true }; }
    catch (e: any) { return { ok: false, reason: String(e?.reason ?? e?.info?.error?.message ?? e?.shortMessage ?? e).slice(0, 200) }; }
  }

  // ── 1 & 2: FeeRouter.newest / FeeRouter.launch — functional bridge ──
  for (const [key, label, minOut] of [
    ["feeRouterNew", "FeeRouter(newest)", 99_990n],
    ["feeRouterLaunch", "FeeRouter(launch)", 0n],
  ] as const) {
    const address = TARGETS[key];
    const contract = new ethers.Contract(address, FEE_ROUTER, provider);
    const entry: Result = { contract: label, address, action: "bridge(0.10 USDC, Arc->Base)", functional: true };
    try {
      entry.feeBps = (await contract.feeBps()).toString();
      entry.paused = await contract.paused();
      const data = contract.interface.encodeFunctionData("bridge", [AMOUNT, BASE_DOMAIN, me32, FINALITY, minOut]);
      // Approve first so the simulation reaches the contract logic, not the allowance check.
      if (broadcast) entry.approvalTx = await ensureAllowance(address, AMOUNT);
      const sim = await simulate(address, data);
      entry.simulation = sim.ok ? "pass" : "revert";
      if (!sim.ok) entry.revertReason = sim.reason;
      if (sim.ok && broadcast) {
        const { tx, block } = await send(label, async () => ({ to: address, data }));
        entry.actionTx = tx;
        entry.block = block;
        const receipt = await provider.getTransactionReceipt(tx);
        const events = (receipt?.logs ?? []).flatMap((log) => {
          try { const p = contract.interface.parseLog(log); return p?.name === "BridgeInitiated" ? [p] : []; } catch { return []; }
        });
        entry.bridgeInitiatedEvents = events.length;
        entry.verdict = events.length === 1 ? "PASS" : "TX MINED, BridgeInitiated count unexpected";
      } else if (!sim.ok) {
        entry.verdict = "FAIL (reverted in pre-broadcast simulation; no transaction sent)";
      } else {
        entry.verdict = "simulation passed (broadcast disabled)";
      }
    } catch (e: any) {
      entry.verdict = "ERROR";
      entry.error = String(e?.message ?? e).slice(0, 300);
    }
    record(entry);
    journal.results = results;
    save(journal);
  }

  // ── 3: Corrected relay — source burn Arc -> Base ──
  {
    const address = TARGETS.relayCorrected;
    const contract = new ethers.Contract(address, RELAY, provider);
    const entry: Result = { contract: "GasRelayerV2(corrected 0x64D160)", address, action: "depositForBurnWithHook(0.10 USDC, Arc->Base)", functional: true };
    try {
      entry.counterpartRelay = await contract.counterpartRelay();
      entry.paused = await contract.paused();
      const data = contract.interface.encodeFunctionData("depositForBurnWithHook", [AMOUNT, BASE_DOMAIN, ethers.zeroPadValue(BASE_RELAY, 32), me, RELAY_FEE, 0n, FINALITY]);
      if (broadcast) entry.approvalTx = await ensureAllowance(address, AMOUNT);
      const sim = await simulate(address, data);
      entry.simulation = sim.ok ? "pass" : "revert";
      if (!sim.ok) entry.revertReason = sim.reason;
      if (sim.ok && broadcast) {
        const { tx, block } = await send("relay corrected source burn", async () => ({ to: address, data }));
        entry.actionTx = tx;
        entry.block = block;
        const receipt = await provider.getTransactionReceipt(tx);
        const sent = (receipt?.logs ?? []).filter((l) => l.address.toLowerCase() === MESSAGE_TRANSMITTER.toLowerCase() && l.topics[0] === MSG_TOPIC);
        entry.messageSentEvents = sent.length;
        entry.verdict = sent.length === 1 ? "PASS" : "TX MINED, MessageSent count unexpected";
      } else if (!sim.ok) {
        entry.verdict = "FAIL (reverted in pre-broadcast simulation; no transaction sent)";
      } else {
        entry.verdict = "simulation passed (broadcast disabled)";
      }
    } catch (e: any) {
      entry.verdict = "ERROR";
      entry.error = String(e?.message ?? e).slice(0, 300);
    }
    record(entry);
    journal.results = results;
    save(journal);
  }

  // ── 4: Launch relay — simulation only (funds would go to an unverified Base relay) ──
  {
    const address = TARGETS.relayLaunch;
    const contract = new ethers.Contract(address, RELAY, provider);
    const entry: Result = { contract: "GasRelayerV2(launch 0xD52a7d)", address, action: "depositForBurnWithHook (simulation only)", functional: true };
    try {
      entry.counterpartRelay = await contract.counterpartRelay();
      entry.paused = await contract.paused();
      const data = contract.interface.encodeFunctionData("depositForBurnWithHook", [AMOUNT, BASE_DOMAIN, ethers.zeroPadValue(ARC_LAUNCH_BASE_RELAY, 32), me, RELAY_FEE, 0n, FINALITY]);
      const sim = await simulate(address, data);
      entry.simulation = sim.ok ? "pass" : "revert";
      if (!sim.ok) entry.revertReason = sim.reason;
      entry.verdict = sim.ok
        ? "simulation passed; NOT broadcast (destination Base relay is unverified; broadcasting would move funds toward a stalled relay)"
        : "logic reachable but reverted in simulation; not broadcast";
    } catch (e: any) {
      entry.verdict = "ERROR";
      entry.error = String(e?.message ?? e).slice(0, 300);
    }
    record(entry);
    journal.results = results;
    save(journal);
  }

  // ── 5 & 6 & launch relay: control-plane pause/unpause (reversible) ──
  for (const [label, address] of [
    ["GasRelayerV2(simple 0x8d4B57)", TARGETS.gasRelayerV2Simple],
    ["GasRelayerV2(launch 0xD52a7d)", TARGETS.relayLaunch],
    ["Paymaster(0x6AD3F2)", TARGETS.paymaster],
  ] as const) {
    const contract = new ethers.Contract(address, ADMIN, wallet);
    const entry: Result = { contract: label, address, action: "pause() then unpause()", functional: false, note: "Reversible control-plane test: exercises onlyOwner, state change and events." };
    try {
      if (broadcast) {
        const before = await contract.paused();
        const p = await send(`${label} pause`, () => contract.pause.populateTransaction());
        const mid = await contract.paused();
        const u = await send(`${label} unpause`, () => contract.unpause.populateTransaction());
        const after = await contract.paused();
        entry.pausedBefore = before;
        entry.pausedAfterPause = mid;
        entry.pausedAfterUnpause = after;
        entry.pauseTx = p.tx;
        entry.unpauseTx = u.tx;
        entry.block = p.block;
        entry.verdict = (!before && mid && !after) ? "PASS" : "state verification failed";
      } else {
        const data = contract.interface.encodeFunctionData("pause");
        const sim = await simulate(address, data);
        entry.simulation = sim.ok ? "pass" : "revert";
        if (!sim.ok) entry.revertReason = sim.reason;
        entry.verdict = "simulation only";
      }
    } catch (e: any) {
      entry.verdict = "ERROR";
      entry.error = String(e?.message ?? e).slice(0, 300);
    }
    record(entry);
    journal.results = results;
    save(journal);
  }

  // ── Cleanup: leave no residual allowances (broadcast runs only) ──
  const revoked: Record<string, string> = {};
  if (broadcast) {
    for (const [label, address] of [
      ["FeeRouter(newest)", TARGETS.feeRouterNew],
      ["FeeRouter(launch)", TARGETS.feeRouterLaunch],
      ["GasRelayerV2(corrected)", TARGETS.relayCorrected],
    ] as const) {
      const remaining = BigInt(await usdc.allowance(me, address));
      if (remaining > 0n) {
        const { tx } = await send(`revoke ${label}`, () => usdc.approve.populateTransaction(address, 0n));
        revoked[label] = tx;
      }
    }
  }
  journal.revokedAllowances = revoked;
  journal.results = results;
  save(journal);

  const [native, balance] = await Promise.all([provider.getBalance(me), usdc.balanceOf(me)]);
  console.log(`\nArc native after: ${ethers.formatEther(native)}  USDC after: ${(Number(balance) / 1e6).toFixed(6)}`);
  console.log(`Journal: ${JOURNAL}`);
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
