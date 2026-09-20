import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";

const ROOT = resolve(import.meta.dirname, "../..");
const RPC_URL = "https://rpc.mainnet.arc.io";
const CHAIN_ID = 5042n;
const NEW_OWNER = "0xB14436dECe0E552b06ad88dC32e5644eBCbA8F4D";
const OUTPUT = resolve(ROOT, "deployments/arc-mainnet-ownership.json");
const CONTRACTS = {
  GasRelayerV2: {
    address: "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8",
    initiationTxHash: "0xd0612506b559b6507b8c5e68a9869f4c71875dce6f9459fa3ff8b8031c0f220c",
  },
  FeeRouter: {
    address: "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090",
    initiationTxHash: "0xc8815ab53c0b3f213568e1fa75d0ea79d6999140507e13849d7feb20c4eaf047",
  },
} as const;
const ABI = [
  "function owner() view returns(address)",
  "function pendingOwner() view returns(address)",
  "function acceptOwnership()",
] as const;

async function main(): Promise<void> {
  if (!process.argv.includes("--confirm-mainnet")) throw new Error("Missing --confirm-mainnet");
  const privateKey = process.env.RELAYER_PRIVATE_KEY;
  if (!privateKey) throw new Error("RELAYER_PRIVATE_KEY missing");
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) throw new Error(`Wrong chain ${network.chainId}`);
  const wallet = new ethers.Wallet(privateKey, provider);
  if (ethers.getAddress(wallet.address) !== ethers.getAddress(NEW_OWNER)) {
    throw new Error("RELAYER_PRIVATE_KEY does not match the reviewed pending owner");
  }

  const results: Record<string, {
    address: string;
    initiationTxHash: string;
    acceptanceTxHash: string | null;
    acceptanceBlock: number | null;
    owner: string;
    pendingOwner: string;
  }> = {};

  for (const [name, config] of Object.entries(CONTRACTS)) {
    const contract = new ethers.Contract(config.address, ABI, wallet);
    let owner = ethers.getAddress(await contract.owner());
    let pendingOwner = ethers.getAddress(await contract.pendingOwner());
    let acceptanceTxHash: string | null = null;
    let acceptanceBlock: number | null = null;
    if (owner !== ethers.getAddress(NEW_OWNER)) {
      if (pendingOwner !== ethers.getAddress(NEW_OWNER)) {
        throw new Error(`${name} pending owner mismatch`);
      }
      await contract.acceptOwnership.staticCall();
      const transaction = await contract.acceptOwnership();
      acceptanceTxHash = transaction.hash;
      const receipt = await transaction.wait();
      if (!receipt || receipt.status !== 1) throw new Error(`${name} acceptance failed`);
      acceptanceBlock = receipt.blockNumber;
      owner = ethers.getAddress(await contract.owner());
      pendingOwner = ethers.getAddress(await contract.pendingOwner());
    }
    if (owner !== ethers.getAddress(NEW_OWNER) || pendingOwner !== ethers.ZeroAddress) {
      throw new Error(`${name} final ownership verification failed`);
    }
    results[name] = {
      address: config.address,
      initiationTxHash: config.initiationTxHash,
      acceptanceTxHash,
      acceptanceBlock,
      owner,
      pendingOwner,
    };
  }

  const record = {
    chainId: Number(CHAIN_ID),
    network: "Arc Mainnet",
    newOwner: NEW_OWNER,
    newOwnerType: "EOA",
    warning: "User explicitly accepted an EOA owner instead of a multisig or timelock.",
    contracts: results,
  };
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(`Ownership accepted and verified for ${Object.keys(results).join(" and ")}`);
  console.log(`Record written to ${OUTPUT}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});