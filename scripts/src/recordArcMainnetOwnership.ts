import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";

const ROOT = resolve(import.meta.dirname, "../..");
const RPC_URL = "https://rpc.mainnet.arc.io";
const OUT = resolve(ROOT, "deployments/arc-mainnet-ownership.json");

const INTENDED_OWNER = "0xB14436dECe0E552b06ad88dC32e5644eBCbA8F4D";

const CONTRACTS: Array<{ label: string; address: string }> = [
  { label: "GasRelayerV2 (simple)", address: "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8" },
  { label: "FeeRouter (newest)", address: "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090" },
  { label: "GasRelayerV2 (corrected)", address: "0x64D160b7E91e78e52dfc0e8829640E32A919164C" },
  { label: "GasRelayerV2 (launch)", address: "0xD52a7dd875821757440501afFC24Cf2623259AD8" },
  { label: "FeeRouter (launch)", address: "0xb992434D77F1D7c7d235e1caa04b713A9ADeAAcc" },
  { label: "Paymaster", address: "0x6AD3F269d041dE5572771c7050e4F3741d943323" },
];

const ADMIN_ABI = ["function owner() view returns (address)", "function pendingOwner() view returns (address)"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readOrNull(c: ethers.Contract, fn: string): Promise<string | null> {
  for (let i = 1; i <= 4; i++) {
    try { return String(await c.getFunction(fn).staticCall()); }
    catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg.includes("could not decode") || msg.includes("no matching") || msg.includes("call revert")) return null;
      if (i === 4) return null;
      await sleep(1000 * i);
    }
  }
  return null;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const network = await provider.getNetwork();
  if (network.chainId !== 5042n) throw new Error(`Unexpected chain ${network.chainId}`);

  const contracts = [];
  let allAccepted = true;
  for (const { label, address } of CONTRACTS) {
    const c = new ethers.Contract(address, ADMIN_ABI, provider);
    const owner = await readOrNull(c, "owner");
    const pendingOwner = await readOrNull(c, "pendingOwner");
    const accepted = owner !== null && pendingOwner === null && ethers.getAddress(owner) === ethers.getAddress(INTENDED_OWNER);
    if (!accepted) allAccepted = false;
    contracts.push({ label, address, owner, pendingOwner, ownershipHandoffComplete: accepted });
    await sleep(400);
  }

  const record = {
    schemaVersion: 1,
    network: "Arc Mainnet",
    chainId: 5042,
    intendedOwner: INTENDED_OWNER,
    ownershipHandoffComplete: allAccepted,
    status: allAccepted
      ? "All listed contracts are owned by the intended owner."
      : "Two-step transfer in progress: the intended owner is recorded only as pendingOwner and has not called acceptOwnership(). The deployer remains the owner until it does. Acceptance requires the private key of the intended owner, which is not available to the agent.",
    howToComplete: [
      "From the wallet " + INTENDED_OWNER + ", call acceptOwnership() on each contract that still lists it as pendingOwner.",
      "Re-run scripts/src/recordArcMainnetOwnership.ts to confirm owner == intendedOwner and pendingOwner == null, flipping ownershipHandoffComplete to true.",
    ],
    contracts,
  };

  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(record, null, 2));
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
