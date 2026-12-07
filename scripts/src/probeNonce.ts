import { ethers } from "ethers";

const RPC = process.env.ARC_RPC ?? "https://rpc.mainnet.arc.io";

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) throw new Error("DEPLOYER_PRIVATE_KEY missing");
  const me = new ethers.Wallet(key).address;
  console.log(await provider.getTransactionCount(me, "latest"));
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
