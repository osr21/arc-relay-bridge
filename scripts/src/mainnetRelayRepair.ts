/**
 * Fail-closed repair deployment for the corrected GasRelayerV2 ABI.
 *
 * This operator is intentionally separate from mainnetLaunch.ts: the original
 * deployment journal is evidence and must never be rewritten by a repair.
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { createHash } from "crypto";
import { ethers } from "ethers";
// @ts-ignore solc has no declarations
import solc from "solc";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OWNER = "0xdb5019b8DfbccEF8906C39B16a4870082eAbBc4C";
const TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const FEE = 50_000n;
const CAPS = { Arc: ethers.parseEther("0.18"), Base: ethers.parseEther("0.00006") };
const CHAINS = [
  { name: "Arc", id: 5042, domain: 26, rpc: "https://rpc.mainnet.arc.io", usdc: "0x3600000000000000000000000000000000000000" },
  { name: "Base", id: 8453, domain: 6, rpc: "https://mainnet.base.org", fallback: "https://base-rpc.publicnode.com", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
] as const;
const PLAN = resolve(ROOT, "docs/mainnet-relay-repair-plan.json");
const STATE = resolve(ROOT, "docs/mainnet-relay-repair-state.json");
const MANIFEST = resolve(ROOT, "docs/mainnet-relay-repair-manifest.json");
const ORIGINAL_STATE = resolve(ROOT, "docs/mainnet-deployment-state.json");
const LOCK = resolve(ROOT, "docs/mainnet-launch.lock");
const die = (message: string): never => { throw new Error(message); };
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const atomic = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n"); renameSync(tmp, path); };
const address = (value: string) => ethers.getAddress(value);

type Chain = typeof CHAINS[number];
type PlanChain = { name: string; chainId: number; domain: number; nonce: number; relay: string; counterpart: string };
type Plan = { version: 1; sourceHash: string; configHash: string; owner: string; chains: PlanChain[]; simulation: string };
type Receipt = { status: number; block: number; gasUsed: string; actualCost: string; hash: string };
type Action = { id: string; chainId: number; nonce: number; to?: string; data: string; value: string; gasLimit: string; gasPrice: string; maxCost: string; raw?: string; hash?: string; receipt?: Receipt };
type State = { version: 1; planHash: string; actions: Action[]; actual: Record<string, string> };

class ChainProvider {
  readonly primary: ethers.JsonRpcProvider;
  readonly fallback?: ethers.JsonRpcProvider;
  private selected?: ethers.JsonRpcProvider;
  constructor(readonly chainId: number, primary: string, fallback?: string) {
    this.primary = new ethers.JsonRpcProvider(primary, chainId, { staticNetwork: true });
    this.fallback = fallback ? new ethers.JsonRpcProvider(fallback, chainId, { staticNetwork: true }) : undefined;
  }
  async initialize() {
    for (const candidate of [this.primary, this.fallback].filter(Boolean) as ethers.JsonRpcProvider[]) {
      try {
        if (BigInt(await candidate.send("eth_chainId", [])) === BigInt(this.chainId)) { this.selected = candidate; return this; }
      } catch { /* try the next endpoint */ }
    }
    return die(`no chain-verified RPC for ${this.chainId}`);
  }
  provider() { return this.selected ?? die(`RPC ${this.chainId} was not initialized`); }
  async run<T>(operation: (provider: ethers.JsonRpcProvider) => Promise<T>) {
    const candidates = [this.selected, this.primary, this.fallback].filter(Boolean) as ethers.JsonRpcProvider[];
    let last: unknown;
    for (const candidate of [...new Set(candidates)]) {
      try {
        if (BigInt(await candidate.send("eth_chainId", [])) !== BigInt(this.chainId)) die(`RPC chain mismatch for ${this.chainId}`);
        return await operation(candidate);
      } catch (error) { last = error; }
    }
    throw last ?? new Error("no verified provider");
  }
  count(tag: "pending" | "latest" = "pending") { return this.run(p => p.getTransactionCount(OWNER, tag)); }
  estimate(request: ethers.TransactionRequest) { return this.run(p => p.estimateGas(request)); }
  feeData() { return this.run(p => p.getFeeData()); }
  receipt(hash: string) { return this.run(p => p.getTransactionReceipt(hash)); }
  code(target: string) { return this.run(p => p.getCode(target)); }
  contractProvider() { return this.provider(); }
}

function sourceHash() {
  return createHash("sha256").update(readFileSync(resolve(ROOT, "contracts/GasRelayerV2.sol"))).digest("hex");
}
function configHash() {
  return createHash("sha256").update(JSON.stringify({
    owner: OWNER, transmitter: TRANSMITTER, tokenMessenger: TOKEN_MESSENGER, fee: FEE.toString(),
    caps: Object.fromEntries(Object.entries(CAPS).map(([name, value]) => [name, value.toString()])),
    chains: CHAINS.map(({ name, id, domain, rpc, usdc }) => ({ name, id, domain, rpc, usdc })),
    compiler: { version: "0.8.20", optimizerRuns: 200, evmVersion: "paris" }, sourceHash: sourceHash(),
    correction: "Circle TokenMessengerV2.depositForBurnWithHook returns no data",
  })).digest("hex");
}
function compile() {
  const file = "GasRelayerV2.sol";
  const content = readFileSync(resolve(ROOT, "contracts", file), "utf8");
  const output = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { [file]: { content } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } } })));
  const errors = (output.errors ?? []).filter((error: { severity: string }) => error.severity === "error");
  if (errors.length) die(errors.map((error: { formattedMessage: string }) => error.formattedMessage).join("\n"));
  const artifact = output.contracts?.[file]?.GasRelayerV2;
  if (!artifact?.evm?.bytecode?.object) die("current GasRelayerV2 has no bytecode");
  return { abi: artifact.abi, bytecode: `0x${artifact.evm.bytecode.object}` };
}
function parseArgs(input: string[]) {
  const args = input[0] === "--" ? input.slice(1) : input;
  const execute = args.includes("--execute"), planOnly = args.includes("--plan");
  if (execute && planOnly) die("conflicting --execute and --plan");
  const known = new Set([
    "--execute", "--plan", "--ack-mainnet", "--ack-review-passed",
    `--ack-owner=${OWNER}`, "--ack-caps=arc:0.18,base:0.00006",
    "--ack-fee=0.05", "--ack-correction=circle-hook-no-return",
  ]);
  for (const arg of args) if (!known.has(arg)) die(`unknown CLI argument ${arg}`);
  if (args.filter(arg => arg === "--execute").length > 1 || args.filter(arg => arg === "--plan").length > 1)
    die("duplicate CLI mode");
  return { args, execute, planOnly };
}
function acknowledgements(args: string[]) {
  for (const required of [
    "--ack-mainnet", `--ack-owner=${OWNER}`, "--ack-caps=arc:0.18,base:0.00006",
    "--ack-fee=0.05", "--ack-correction=circle-hook-no-return", "--ack-review-passed",
  ]) if (!args.includes(required)) die(`missing exact acknowledgement ${required}`);
}
function acquireLock() {
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, "utf8").trim());
    try { process.kill(pid, 0); die("operator lock exists"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") die("operator lock exists"); unlinkSync(LOCK); }
  }
  writeFileSync(LOCK, `${process.pid}\n`, { flag: "wx" });
}
function releaseLock() { try { unlinkSync(LOCK); } catch { /* already released */ } }
function priorReservation(chainId: number) {
  if (!existsSync(ORIGINAL_STATE)) die("original deployment state is required for cumulative-cap accounting");
  const state = json(ORIGINAL_STATE);
  const originalPlan = resolve(ROOT, "docs/mainnet-launch-plan.json");
  if (state.version !== 4 || !existsSync(originalPlan) || state.planHash !== json(originalPlan).configHash ||
      !Array.isArray(state.actions)) die("original deployment evidence is invalid");
  return (state.actions ?? []).filter((action: any) => action.chainId === chainId)
    .reduce((sum: bigint, action: any) => {
      if (action.receipt?.status === 1) return sum + BigInt(action.receipt.actualCost);
      if (!action.receipt && action.raw && action.hash) return sum + BigInt(action.maxCost);
      if (action.receipt || action.raw || action.hash) die("original deployment evidence contains a non-canonical pending action");
      return sum;
    }, 0n);
}
function validateRaw(action: Action) {
  const raw = action.raw ?? die(`${action.id}: no raw transaction`);
  const tx = ethers.Transaction.from(raw);
  if (!tx.from || address(tx.from) !== address(OWNER) || Number(tx.chainId) !== action.chainId || tx.nonce !== action.nonce ||
      (action.to ? !tx.to || address(tx.to) !== address(action.to) : tx.to !== null) ||
      tx.data.toLowerCase() !== action.data.toLowerCase() || tx.value !== BigInt(action.value) ||
      tx.gasLimit !== BigInt(action.gasLimit) || tx.gasPrice !== BigInt(action.gasPrice) ||
      ethers.keccak256(raw) !== action.hash) die(`${action.id}: raw transaction mismatch`);
}
function loadState(planHash: string): State {
  if (!existsSync(STATE)) return { version: 1, planHash, actions: [], actual: {} };
  const state = json(STATE) as State;
  if (state.version !== 1 || state.planHash !== planHash || !Array.isArray(state.actions) || !state.actual) die("invalid repair state");
  const ids = new Set<string>(), nonces = new Set<string>();
  for (const action of state.actions) {
    if (!action.id || ids.has(action.id) || !Number.isSafeInteger(action.nonce) || !CHAINS.some(c => c.id === action.chainId) ||
        !ethers.isHexString(action.data) || BigInt(action.value) !== 0n || BigInt(action.gasLimit) < 0n || BigInt(action.gasPrice) < 0n || BigInt(action.maxCost) < 0n) die("invalid repair action");
    if (nonces.has(`${action.chainId}:${action.nonce}`)) die("duplicate repair nonce");
    ids.add(action.id); nonces.add(`${action.chainId}:${action.nonce}`);
    if (action.raw) validateRaw(action);
    if (action.receipt && (action.receipt.status !== 1 || action.receipt.hash !== action.hash)) die(`${action.id}: invalid receipt`);
  }
  return state;
}
async function makePlan(providers: ChainProvider[], compiled: { abi: any; bytecode: string }): Promise<Plan> {
  const nonces = await Promise.all(providers.map(provider => provider.count()));
  const relays = nonces.map(nonce => ethers.getCreateAddress({ from: OWNER, nonce }));
  const chains = CHAINS.map((chain, index) => ({ name: chain.name, chainId: chain.id, domain: chain.domain, nonce: nonces[index], relay: relays[index], counterpart: relays[1 - index] }));
  return { version: 1, sourceHash: sourceHash(), configHash: configHash(), owner: OWNER, chains, simulation: "not run: eth_call state overrides are endpoint-specific; deployment requires constructor and getter verification" };
}
function validatePlan(plan: Plan) {
  if (plan.version !== 1 || plan.owner !== OWNER || plan.sourceHash !== sourceHash() || plan.configHash !== configHash() || plan.chains.length !== 2) die("invalid repair plan");
  for (const chain of CHAINS) {
    const item = plan.chains.find(candidate => candidate.name === chain.name);
    if (!item || item.chainId !== chain.id || item.domain !== chain.domain || !Number.isSafeInteger(item.nonce) || item.nonce < 0 ||
        address(item.relay) !== ethers.getCreateAddress({ from: OWNER, nonce: item.nonce }) ||
        item.counterpart !== plan.chains.find(candidate => candidate.name !== chain.name)?.relay) die("repair plan does not recompute");
  }
}
function reservation(state: State, chainId: number, extra: bigint) {
  return priorReservation(chainId) + state.actions.filter(action => action.chainId === chainId)
    .reduce((sum, action) => sum + (action.receipt ? BigInt(action.receipt.actualCost) : BigInt(action.maxCost)), 0n) + extra;
}
function assertCap(state: State, chain: Chain, extra: bigint) {
  if (reservation(state, chain.id, extra) > CAPS[chain.name]) die(`${chain.name}: approved cumulative cap exceeded`);
}
async function deployAction(action: Action, provider: ChainProvider, wallet: ethers.Wallet, state: State, chain: Chain) {
  const existing = state.actions.find(candidate => candidate.id === action.id);
  if (existing) {
    if (existing.chainId !== action.chainId || existing.nonce !== action.nonce || existing.data !== action.data || existing.to !== action.to || existing.value !== action.value) die(`${action.id}: canonical request changed`);
    action = existing;
  }
  if (action.receipt) return;
  if (!action.raw) {
    const gas = await provider.estimate({ from: OWNER, data: action.data, value: 0 });
    const gasPrice = (await provider.feeData()).gasPrice ?? die(`${chain.name}: no gas price`);
    action.gasLimit = (gas * 110n / 100n + 1n).toString(); action.gasPrice = gasPrice.toString(); action.maxCost = (BigInt(action.gasLimit) * gasPrice).toString();
    assertCap(state, chain, BigInt(action.maxCost));
    action.raw = await wallet.signTransaction({ chainId: chain.id, nonce: action.nonce, data: action.data, value: 0, gasLimit: action.gasLimit, gasPrice });
    action.hash = ethers.keccak256(action.raw); validateRaw(action); state.actions.push(action); atomic(STATE, state);
  }
  validateRaw(action);
  let receipt = await provider.receipt(action.hash!);
  for (let attempt = 0; !receipt && attempt < 3; attempt++) {
    try {
      const tx = await provider.run(p => p.broadcastTransaction(action.raw!));
      if (tx.hash !== action.hash) die(`${action.id}: broadcast hash mismatch`);
      receipt = await tx.wait() ?? await provider.receipt(action.hash!);
    } catch {
      receipt = await provider.receipt(action.hash!);
      if (!receipt && attempt < 2) await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
  const mined = receipt ?? die(`${action.id}: missing receipt`);
  if (mined.status !== 1) die(`${action.id}: failed receipt`);
  const cost = mined.gasUsed * mined.gasPrice;
  action.receipt = { status: 1, block: mined.blockNumber, gasUsed: mined.gasUsed.toString(), actualCost: cost.toString(), hash: mined.hash };
  state.actual[String(chain.id)] = (BigInt(state.actual[String(chain.id)] ?? "0") + cost).toString(); atomic(STATE, state);
}
async function verify(chain: Chain, provider: ChainProvider, item: PlanChain) {
  const code = await provider.code(item.relay); if (code === "0x") die(`${chain.name}: repaired relay has no code`);
  const contract = new ethers.Contract(item.relay, [
    "function owner() view returns(address)", "function usdc() view returns(address)", "function messageTransmitter() view returns(address)",
    "function tokenMessenger() view returns(address)", "function localDomain() view returns(uint32)", "function remoteDomain() view returns(uint32)",
    "function counterpartRelay() view returns(bytes32)", "function feeRecipient() view returns(address)", "function relayFee() view returns(uint256)",
    "function protocolVersion() view returns(string)", "function paused() view returns(bool)",
  ], provider.contractProvider());
  const checks: [string, unknown, unknown][] = [
    ["owner", await contract.owner(), OWNER], ["usdc", await contract.usdc(), chain.usdc],
    ["messageTransmitter", await contract.messageTransmitter(), TRANSMITTER], ["tokenMessenger", await contract.tokenMessenger(), TOKEN_MESSENGER],
    ["localDomain", Number(await contract.localDomain()), chain.domain], ["remoteDomain", Number(await contract.remoteDomain()), CHAINS.find(candidate => candidate.name !== chain.name)!.domain],
    ["counterpartRelay", (await contract.counterpartRelay()).toLowerCase(), ethers.zeroPadValue(item.counterpart, 32).toLowerCase()],
    ["feeRecipient", await contract.feeRecipient(), OWNER], ["relayFee", BigInt(await contract.relayFee()), FEE],
    ["protocolVersion", await contract.protocolVersion(), "gas-relayer-v2/cctp-v2-hook-v1"],
  ];
  for (const [name, got, expected] of checks) if (String(got).toLowerCase() !== String(expected).toLowerCase()) die(`${chain.name}.${name} mismatch`);
  if (await contract.paused()) die(`${chain.name}: repaired relay is paused`);
}
async function main() {
  const { args, execute, planOnly } = parseArgs(process.argv.slice(2));
  const providers = CHAINS.map(chain => chain.name === "Base"
    ? new ChainProvider(chain.id, chain.fallback, chain.rpc)
    : new ChainProvider(chain.id, chain.rpc));
  const compiled = compile();
  if (!execute) {
    for (const provider of providers) await provider.initialize();
    let plan: Plan;
    if (existsSync(PLAN)) { plan = json(PLAN); validatePlan(plan); } else { plan = await makePlan(providers, compiled); atomic(PLAN, plan); }
    if (planOnly) {
      const empty: State = { version: 1, planHash: plan.configHash, actions: [], actual: {} };
      const rows = [];
      for (let i = 0; i < 2; i++) {
        const item = plan.chains[i], chain = CHAINS[i];
        const tx = await new ethers.ContractFactory(compiled.abi, compiled.bytecode).getDeployTransaction(chain.usdc, TRANSMITTER, OWNER, FEE, TOKEN_MESSENGER, chain.domain, CHAINS[1 - i].domain, ethers.zeroPadValue(plan.chains[1 - i].relay, 32));
        const gas = await providers[i].estimate({ from: OWNER, data: tx.data, value: 0 });
        const gasPrice = (await providers[i].feeData()).gasPrice ?? die(`${chain.name}: no gas price`);
        const maxCost = (gas * 110n / 100n + 1n) * gasPrice; assertCap(empty, chain, maxCost);
        rows.push({ chain: chain.name, nonce: item.nonce, relay: item.relay, counterpart: item.counterpart, gas: gas.toString(), gasLimit110pct: (gas * 110n / 100n + 1n).toString(), gasPrice: gasPrice.toString(), maxCost: maxCost.toString(), priorReservation: priorReservation(chain.id).toString(), cap: CAPS[chain.name].toString() });
      }
      console.log(JSON.stringify({ mode: "repair-plan", plan, reservations: rows }, null, 2)); return;
    }
    console.log(JSON.stringify({ mode: "repair-dry-run", sourceHash: plan.sourceHash, correction: "Circle hook burn has no return value", caps: Object.fromEntries(Object.entries(CAPS).map(([name, value]) => [name, value.toString()])) }, null, 2)); return;
  }
  acknowledgements(args); acquireLock();
  try {
    for (const provider of providers) await provider.initialize();
    const plan = existsSync(PLAN) ? json(PLAN) as Plan : die("run --plan first"); validatePlan(plan);
    const state = loadState(plan.configHash);
    const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY ?? die("DEPLOYER_PRIVATE_KEY is required only with --execute"));
    if (address(wallet.address) !== address(OWNER)) die("deployer key is not owner");
    for (let i = 0; i < 2; i++) {
      const chain = CHAINS[i], tx = await new ethers.ContractFactory(compiled.abi, compiled.bytecode).getDeployTransaction(chain.usdc, TRANSMITTER, OWNER, FEE, TOKEN_MESSENGER, chain.domain, CHAINS[1 - i].domain, ethers.zeroPadValue(plan.chains[1 - i].relay, 32));
      if (!state.actions.some(action => action.id === `${chain.name}-corrected-relay`) && await providers[i].count() !== plan.chains[i].nonce)
        die(`${chain.name}: pending nonce changed since repair plan; rerun --plan`);
      await deployAction({ id: `${chain.name}-corrected-relay`, chainId: chain.id, nonce: plan.chains[i].nonce, data: String(tx.data), value: "0", gasLimit: "0", gasPrice: "0", maxCost: "0" }, providers[i], wallet, state, chain);
      await verify(chain, providers[i], plan.chains[i]);
    }
    atomic(MANIFEST, { version: 1, planHash: plan.configHash, sourceHash: plan.sourceHash, owner: OWNER, correctedRelays: plan.chains, verifiedCanary: false, capabilitiesEnabled: false, canaryDirections: [] });
  } finally { releaseLock(); }
}
void main().catch(error => { console.error(`mainnet-relay-repair failed: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });