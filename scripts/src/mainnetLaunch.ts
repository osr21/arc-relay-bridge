/**
 * Fail-closed Arc/Base mainnet operator.
 *
 * This file deliberately has one transaction primitive.  Nothing in this
 * program calls Contract.sendTransaction or ContractFactory.deploy: every
 * transaction is encoded, estimated, signed, journalled and then broadcast as
 * the exact raw bytes that were journalled.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync, statSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import { ethers } from "ethers";
// @ts-ignore solc has no declarations
import solc from "solc";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OWNER = "0xdb5019b8DfbccEF8906C39B16a4870082eAbBc4C";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const FEE = 50_000n, CANARY = 100_000n;
const CHAINS = [
  { name: "Arc", id: 5042, domain: 26, rpc: "https://rpc.mainnet.arc.io", usdc: "0x3600000000000000000000000000000000000000", cap: ethers.parseEther("0.12") },
  { name: "Base", id: 8453, domain: 6, rpc: "https://mainnet.base.org", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", cap: ethers.parseEther("0.00005") },
] as const;
const PLAN = resolve(ROOT, "docs/mainnet-launch-plan.json");
const STATE = resolve(ROOT, "docs/mainnet-deployment-state.json");
const MANIFEST = resolve(ROOT, "docs/mainnet-deployment-manifest.json");
const LOCK = resolve(ROOT, "docs/mainnet-launch.lock");
const abi = {
  relay: ["function relay(bytes,bytes,address,uint256)", "function owner() view returns(address)", "function usdc() view returns(address)", "function messageTransmitter() view returns(address)", "function tokenMessenger() view returns(address)", "function localDomain() view returns(uint32)", "function remoteDomain() view returns(uint32)", "function counterpartRelay() view returns(bytes32)", "function feeRecipient() view returns(address)", "function relayFee() view returns(uint256)", "function protocolVersion() view returns(string)", "event Relayed(address indexed recipient,uint256 grossAmount,uint256 fee)"],
  paymaster: ["function usdc() view returns(address)", "function owner() view returns(address)", "function relayer() view returns(address)", "function feeRecipient() view returns(address)", "function gasRate() view returns(uint256)", "function entryPoint() view returns(address)"],
  feeRouter: ["function usdc() view returns(address)", "function owner() view returns(address)", "function feeRecipient() view returns(address)", "function feeBps() view returns(uint256)", "function tokenMessenger() view returns(address)"],
  token: ["function allowance(address,address) view returns(uint256)", "function approve(address,uint256) returns(bool)", "function balanceOf(address) view returns(uint256)"],
};
type Chain = typeof CHAINS[number];
type Compiled = { abi: ethers.InterfaceAbi; bytecode: string };
type Action = { id: string; chainId: number; nonce: number; to?: string; data: string; value: string; gasLimit: string; gasPrice: string; maxCost: string; raw?: string; hash?: string; receipt?: { status: number; block: number; gasUsed: string; actualCost: string } };
type State = { version: 4; planHash: string; actions: Action[]; actual: Record<string, string>; canaryProofs: Record<string, unknown> };
type Plan = { version: 4; configHash: string; owner: string; chains: Array<{ name: string; nonce: number; relay: string; paymaster: string; feeRouter: string }> };
const die = (s: string): never => { throw new Error(s); };
const has = (a: string[], x: string) => a.includes(x);
function atomic(path: string, value: unknown) { mkdirSync(dirname(path), { recursive: true }); const t = `${path}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(value, null, 2) + "\n"); renameSync(t, path); }
function configHash() {
  const chains = CHAINS.map(c => ({ ...c, cap: c.cap.toString() }));
  const sources = ["GasRelayerV2", "Paymaster", "FeeRouter"].map(name =>
    createHash("sha256").update(readFileSync(resolve(ROOT, "contracts", `${name}.sol`))).digest("hex"));
  return createHash("sha256").update(JSON.stringify({
    OWNER, TOKEN_MESSENGER, MESSAGE_TRANSMITTER, ENTRY_POINT,
    FEE: FEE.toString(), CANARY: CANARY.toString(), CHAINS: chains,
    sources, compiler: { version: "0.8.20", optimizerRuns: 200, evmVersion: "paris" },
  })).digest("hex");
}
function compile(name: string): Compiled {
  const file = `${name}.sol`, content = readFileSync(resolve(ROOT, "contracts", file), "utf8");
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { [file]: { content } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } })));
  const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errors.length) die(errors.map((e: { formattedMessage: string }) => e.formattedMessage).join("\n"));
  const c = out.contracts?.[file]?.[name]; if (!c?.evm?.bytecode?.object) die(`no bytecode for current ${file}`);
  return { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
}
function ack(a: string[]) {
  for (const x of ["--ack-mainnet", `--ack-owner=${OWNER}`, "--ack-caps=arc:0.12,base:0.00005", "--ack-fee=0.05", "--ack-canary=0.10", "--ack-preflight-diagnostic", "--ack-review-passed"])
    if (!has(a, x)) die(`missing exact acknowledgement ${x}`);
}
function acquireLock() {
  try {
    if (existsSync(LOCK)) { const pid = Number(readFileSync(LOCK, "utf8").trim()); try { process.kill(pid, 0); die("operator lock exists"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") die("operator lock exists"); unlinkSync(LOCK); } }
    writeFileSync(LOCK, `${process.pid}\n`, { flag: "wx" });
  } catch { die("operator lock exists"); }
}
function releaseLock() { try { unlinkSync(LOCK); } catch { /* already removed */ } }
function loadState(planHash: string): State {
  if (!existsSync(STATE)) return { version: 4, planHash, actions: [], actual: {}, canaryProofs: {} };
  const s = JSON.parse(readFileSync(STATE, "utf8")) as State;
  if (s.version !== 4 || s.planHash !== planHash || !Array.isArray(s.actions) || !s.canaryProofs) die("invalid or incompatible atomic state");
  for (const a of s.actions) {
    if (!a || typeof a.id !== "string" || !CHAINS.some(c => c.id === a.chainId) || !Number.isSafeInteger(a.nonce) ||
        (a.to !== undefined && !ethers.isAddress(a.to)) || !ethers.isHexString(a.data) ||
        BigInt(a.value) !== 0n || BigInt(a.gasLimit) < 0n || BigInt(a.gasPrice) < 0n || BigInt(a.maxCost) < 0n) die("invalid persisted action");
    if (a.raw) {
      const tx = ethers.Transaction.from(a.raw);
      if (!a.hash || ethers.keccak256(a.raw) !== a.hash || tx.chainId !== BigInt(a.chainId) || tx.nonce !== a.nonce ||
          (tx.to ?? undefined) !== a.to || tx.data !== a.data || tx.value !== 0n ||
          tx.gasLimit !== BigInt(a.gasLimit) || tx.gasPrice !== BigInt(a.gasPrice)) die(`persisted action ${a.id} does not match signed raw transaction`);
    }
  }
  return s;
}
function deploymentPlan(nonces: number[]): Plan {
  const relays = nonces.map((n, i) => ethers.getCreateAddress({ from: OWNER, nonce: n }));
  return { version: 4, configHash: configHash(), owner: OWNER, chains: CHAINS.map((c, i) => ({ name: c.name, nonce: nonces[i], relay: relays[i], paymaster: ethers.getCreateAddress({ from: OWNER, nonce: nonces[i] + 1 }), feeRouter: ethers.getCreateAddress({ from: OWNER, nonce: nonces[i] + 2 }) })) };
}
function validatePlan(p: Plan) {
  if (p.version !== 4 || p.configHash !== configHash() || p.owner !== OWNER || p.chains.length !== 2) die("invalid fixed plan");
  const expected = deploymentPlan(p.chains.map(c => c.nonce));
  if (JSON.stringify(p) !== JSON.stringify(expected)) die("fixed plan addresses/nonces do not recompute exactly");
}
function reserveTotal(s: State, chainId: number, extra: bigint) {
  const c = CHAINS.find(x => x.id === chainId)!; let total = extra;
  for (const a of s.actions.filter(x => x.chainId === chainId)) total += a.receipt ? BigInt(a.receipt.actualCost) : BigInt(a.maxCost);
  if (total > c.cap) die(`${c.name} cumulative cap exceeded (including unmined reservations)`);
}
async function retryRead<T>(label: string, read: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try { return await read(); }
    catch (error) { last = error; if (attempt < 7) await new Promise(resolve => setTimeout(resolve, 750)); }
  }
  return die(`${label} unavailable after retries: ${last instanceof Error ? last.message : String(last)}`);
}
async function verifyDeployment(p: ethers.JsonRpcProvider, c: Chain, spec: Plan["chains"][number], counterpart: string) {
  const verificationProvider = c.name === "Base" ? new ethers.JsonRpcProvider("https://base-rpc.publicnode.com") : p;
  if (Number((await verificationProvider.getNetwork()).chainId) !== c.id) die(`${c.name}: verification RPC chain mismatch`);
  for (const address of [spec.relay, spec.paymaster, spec.feeRouter]) if ((await verificationProvider.getCode(address)) === "0x") die(`${c.name}: missing deployed code at ${address}`);
  const relay = new ethers.Contract(spec.relay, abi.relay, verificationProvider);
  const read = <T>(label: string, call: () => Promise<T>) => retryRead(`${c.name}.${label}`, call);
  const remoteDomain = await read("relay.remoteDomain", () => relay.remoteDomain({ gasLimit: 1_000_000 }));
  const checks: Array<[string, unknown, unknown]> = [
    ["relay.owner", await read("relay.owner", () => relay.owner()), OWNER], ["relay.usdc", await read("relay.usdc", () => relay.usdc()), c.usdc],
    ["relay.messageTransmitter", await read("relay.messageTransmitter", () => relay.messageTransmitter()), MESSAGE_TRANSMITTER], ["relay.tokenMessenger", await read("relay.tokenMessenger", () => relay.tokenMessenger()), TOKEN_MESSENGER],
    ["relay.localDomain", Number(await read("relay.localDomain", () => relay.localDomain())), c.domain], ["relay.remoteDomain", Number(remoteDomain), CHAINS.find(x => x.id !== c.id)!.domain],
    ["relay.counterpartRelay", (await read("relay.counterpartRelay", () => relay.counterpartRelay())).toLowerCase(), ethers.zeroPadValue(counterpart, 32).toLowerCase()],
    ["relay.feeRecipient", await read("relay.feeRecipient", () => relay.feeRecipient()), OWNER], ["relay.relayFee", BigInt(await read("relay.relayFee", () => relay.relayFee())), FEE],
    ["relay.protocolVersion", await read("relay.protocolVersion", () => relay.protocolVersion()), "gas-relayer-v2/cctp-v2-hook-v1"],
  ];
  // The counterpart is checked separately below; this helper keeps all other
  // getter checks exact and case-insensitive for addresses.
  for (const [name, got, want] of checks) if (typeof got === "string" && typeof want === "string" && ethers.isAddress(got) ? ethers.getAddress(got) !== ethers.getAddress(want) : String(got).toLowerCase() !== String(want).toLowerCase()) die(`${name} mismatch`);
  const pay = new ethers.Contract(spec.paymaster, abi.paymaster, verificationProvider), fee = new ethers.Contract(spec.feeRouter, abi.feeRouter, verificationProvider);
  for (const [name, got, want] of [["paymaster.usdc", await read("paymaster.usdc", () => pay.usdc()), c.usdc], ["paymaster.owner", await read("paymaster.owner", () => pay.owner()), OWNER], ["paymaster.relayer", await read("paymaster.relayer", () => pay.relayer()), spec.relay], ["paymaster.feeRecipient", await read("paymaster.feeRecipient", () => pay.feeRecipient()), OWNER], ["paymaster.gasRate", BigInt(await read("paymaster.gasRate", () => pay.gasRate())), 0n], ["paymaster.entryPoint", await read("paymaster.entryPoint", () => pay.entryPoint()), ENTRY_POINT], ["feeRouter.usdc", await read("feeRouter.usdc", () => fee.usdc()), c.usdc], ["feeRouter.owner", await read("feeRouter.owner", () => fee.owner()), OWNER], ["feeRouter.feeRecipient", await read("feeRouter.feeRecipient", () => fee.feeRecipient()), OWNER], ["feeRouter.feeBps", BigInt(await read("feeRouter.feeBps", () => fee.feeBps())), 0n], ["feeRouter.tokenMessenger", await read("feeRouter.tokenMessenger", () => fee.tokenMessenger()), TOKEN_MESSENGER]] as const)
    if (String(got).toLowerCase() !== String(want).toLowerCase()) die(`${name} mismatch`);
}
/** Generic action executor. It never changes an id/nonce after signing. */
async function executeAction(a: Action, provider: ethers.JsonRpcProvider, wallet: ethers.Wallet, s: State) {
  const old = s.actions.filter(x => x.id === a.id); if (old.length > 1 || (old[0] && old[0] !== a)) die(`action id collision: ${a.id}`);
  if (a.hash) { const r = await provider.getTransactionReceipt(a.hash); if (r) { if (!a.receipt) { a.receipt = { status: Number(r.status), block: r.blockNumber, gasUsed: r.gasUsed.toString(), actualCost: (r.gasUsed * r.gasPrice).toString() }; atomic(STATE, s); } if (r.status !== 1) die(`${a.id} reverted`); return; } }
  if (!a.raw) {
    if (s.actions.some(x => x.id !== a.id && x.chainId === a.chainId && x.nonce === a.nonce)) die(`another action already owns ${a.chainId}/${a.nonce}`);
    const expected = await provider.getTransactionCount(wallet.address, "pending"); if (expected !== a.nonce) die(`${a.id}: expected nonce ${a.nonce}, provider has ${expected}`);
    const gas = await provider.estimateGas({ from: wallet.address, to: a.to, data: a.data, value: a.value, nonce: a.nonce });
    const legacyGasPrice = (await provider.getFeeData()).gasPrice ?? die("provider returned no legacy gasPrice");
    a.gasLimit = (gas * 110n / 100n + 1n).toString(); a.gasPrice = legacyGasPrice.toString(); a.maxCost = (BigInt(a.gasLimit) * legacyGasPrice).toString(); reserveTotal(s, a.chainId, BigInt(a.maxCost));
    a.raw = await wallet.signTransaction({ chainId: a.chainId, nonce: a.nonce, to: a.to, data: a.data, value: a.value, gasLimit: a.gasLimit, gasPrice: a.gasPrice });
    a.hash = ethers.keccak256(a.raw); s.actions.push(a); atomic(STATE, s);
  }
  const raw = a.raw ?? die(`${a.id}: signed transaction journal has no raw transaction`);
  const hash = a.hash ?? die(`${a.id}: signed transaction journal has no hash`);
  if (ethers.keccak256(raw) !== hash) die(`${a.id}: signed transaction journal is invalid`);
  let mined: ethers.TransactionReceipt | null = null;
  try {
    const tx = await provider.broadcastTransaction(raw); if (tx.hash !== hash) die("broadcast hash differs from signed hash");
    mined = await tx.wait();
  } catch {
    mined = await provider.waitForTransaction(hash, 1, 300_000);
  }
  const receipt = mined ?? die("transaction disappeared");
  a.receipt = { status: Number(receipt.status), block: receipt.blockNumber, gasUsed: receipt.gasUsed.toString(), actualCost: (receipt.gasUsed * receipt.gasPrice).toString() }; s.actual[String(a.chainId)] = (BigInt(s.actual[String(a.chainId)] ?? "0") + BigInt(a.receipt.actualCost)).toString(); atomic(STATE, s); if (receipt.status !== 1) die(`${a.id} reverted`);
}
function assertCanonical(prior: Action, planned: Action) {
  for (const key of ["id", "chainId", "nonce", "to", "data", "value"] as const)
    if (prior[key] !== planned[key]) die(`${planned.id}: persisted action differs from current-source canonical request`);
}
async function main() {
  const args = process.argv.slice(2), execute = has(args, "--execute"), planOnly = has(args, "--plan");
  if (!execute && !planOnly && args[0] !== "canary") { console.log(JSON.stringify({ mode: "dry-run", chains: CHAINS.map(c => c.id), source: "current Solidity only", yield: "disabled", live: false }, null, 2)); return; }
  const compiled = { relay: compile("GasRelayerV2"), paymaster: compile("Paymaster"), feeRouter: compile("FeeRouter") };
  const providers = CHAINS.map(c => new ethers.JsonRpcProvider(c.rpc));
  let plan: Plan;
  if (existsSync(PLAN)) { plan = JSON.parse(readFileSync(PLAN, "utf8")); validatePlan(plan); } else { if (execute) die("run --plan first"); plan = deploymentPlan(await Promise.all(providers.map(p => p.getTransactionCount(OWNER, "pending")))); atomic(PLAN, plan); }
  if (args[0] === "canary") {
    const direction = args[args.indexOf("--direction") + 1];
    if (direction !== "arc-to-base" && direction !== "base-to-arc") die("canary requires --direction arc-to-base|base-to-arc");
    const from = direction === "arc-to-base" ? CHAINS[0] : CHAINS[1], to = direction === "arc-to-base" ? CHAINS[1] : CHAINS[0];
    if (planOnly) {
      const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, "utf8")) : null;
      if (!manifest) { console.log(JSON.stringify({ mode: "canary-plan", direction, status: "pending deployment", approvals: "not estimated until relay contracts exist" }, null, 2)); return; }
      if (manifest.planHash !== plan.configHash || !Array.isArray(manifest.chains)) die("manifest does not match fixed plan");
      const fromSpec = plan.chains.find(x => x.name === from.name)!;
      const code = await providers[CHAINS.indexOf(from)].getCode(fromSpec.relay);
      if (code === "0x") { console.log(JSON.stringify({ mode: "canary-plan", direction, status: "pending deployment" }, null, 2)); return; }
      const iface = new ethers.Interface(abi.token);
      const approve = iface.encodeFunctionData("approve", [fromSpec.relay, CANARY]);
      const gas = await providers[CHAINS.indexOf(from)].estimateGas({ from: OWNER, to: from.usdc, data: approve });
      console.log(JSON.stringify({ mode: "canary-plan", direction, approvalGas: gas.toString(), source: from.name, destination: to.name }, null, 2)); return;
    }
    die("live canary requires Iris V2 attestation endpoint configuration and is fail-closed until supplied");
  }
  if (planOnly) {
    // Read-only: reserve all six deployments and reject plans with no canary room.
    for (let i = 0; i < 2; i++) { const c = CHAINS[i];
      const relay = await new ethers.ContractFactory(compiled.relay.abi, compiled.relay.bytecode).getDeployTransaction(c.usdc, MESSAGE_TRANSMITTER, OWNER, FEE, TOKEN_MESSENGER, c.domain, CHAINS[1 - i].domain, ethers.zeroPadValue(plan.chains[1 - i].relay, 32));
      const pay = await new ethers.ContractFactory(compiled.paymaster.abi, compiled.paymaster.bytecode).getDeployTransaction(c.usdc, plan.chains[i].relay, OWNER, 0n);
      const fee = await new ethers.ContractFactory(compiled.feeRouter.abi, compiled.feeRouter.bytecode).getDeployTransaction(OWNER, 0n, c.usdc, TOKEN_MESSENGER);
      const gas = await Promise.all([relay, pay, fee].map(d => providers[i].estimateGas({ from: OWNER, data: d.data, value: d.value ?? 0 })));
      const legacyGasPrice = (await providers[i].getFeeData()).gasPrice ?? die(`${c.name}: provider returned no legacy gasPrice`);
      const reservation = gas.reduce((n, g) => n + (g * 110n / 100n + 1n) * legacyGasPrice, 0n);
      // Canary headroom is deliberately non-zero even when its exact gas is
      // chain-dependent; the complete cap is enforced again per action.
      if (reservation >= c.cap || c.cap - reservation < legacyGasPrice * 100_000n) die(`${c.name}: six deployment reservations leave no realistic canary headroom`);
    }
    console.log(JSON.stringify(plan, null, 2)); return;
  }
  if (!execute) { console.log(JSON.stringify({ mode: "dry-run", plan, live: false }, null, 2)); return; }
  ack(args); const key = process.env.DEPLOYER_PRIVATE_KEY; if (!key) die("DEPLOYER_PRIVATE_KEY is required only for live execution");
  const wallet = new ethers.Wallet(key!); if (ethers.getAddress(wallet.address) !== OWNER) die("DEPLOYER_PRIVATE_KEY does not belong to owner");
  acquireLock(); try {
    const s = loadState(plan.configHash);
    // Deployment actions are encoded from freshly compiled source; the remaining
    // four actions are deliberately appended in nonce order and are resumed.
    for (let i = 0; i < 2; i++) { const c = CHAINS[i], relay = await new ethers.ContractFactory(compiled.relay.abi, compiled.relay.bytecode).getDeployTransaction(c.usdc, MESSAGE_TRANSMITTER, OWNER, FEE, TOKEN_MESSENGER, c.domain, CHAINS[1 - i].domain, ethers.zeroPadValue(plan.chains[1 - i].relay, 32)); const pay = await new ethers.ContractFactory(compiled.paymaster.abi, compiled.paymaster.bytecode).getDeployTransaction(c.usdc, plan.chains[i].relay, OWNER, 0n); const fee = await new ethers.ContractFactory(compiled.feeRouter.abi, compiled.feeRouter.bytecode).getDeployTransaction(OWNER, 0n, c.usdc, TOKEN_MESSENGER);
      for (const [j, d] of [[0, relay], [1, pay], [2, fee]] as const) { const id = `${c.name}-${["relay", "paymaster", "feeRouter"][j]}`; const action: Action = { id, chainId: c.id, nonce: plan.chains[i].nonce + j, data: String(d.data), value: "0", gasLimit: "0", gasPrice: "0", maxCost: "0" }; const prior = s.actions.find(x => x.id === id); if (prior) assertCanonical(prior, action); await executeAction(prior ?? action, providers[i], wallet, s); }
      await verifyDeployment(providers[i], c, plan.chains[i], plan.chains[1 - i].relay);
    }
    atomic(MANIFEST, { version: 1, planHash: plan.configHash, owner: OWNER, chains: plan.chains, verifiedCanary: false, capabilitiesEnabled: false });
  } finally { releaseLock(); }
}
void main().catch(e => { console.error(`mainnet-launch failed: ${e instanceof Error ? e.message : String(e)}`); process.exitCode = 1; });