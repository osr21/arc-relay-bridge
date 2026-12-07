import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";

const ROOT = resolve(import.meta.dirname, "../..");
const JOURNAL = resolve(ROOT, "deployments/arc-mainnet-full-test.json");
const ARC_RPC = "https://rpc.mainnet.arc.io";
const USDC = "0x3600000000000000000000000000000000000000";

const ADMIN = ["function pause()", "function unpause()", "function paused() view returns(bool)"];
const ERC20 = ["function approve(address,uint256) returns(bool)", "function allowance(address,address) view returns(uint256)"];

const CONTROL_TESTS: Array<[string, string]> = [
  ["GasRelayerV2(launch 0xD52a7d)", "0xD52a7dd875821757440501afFC24Cf2623259AD8"],
  ["Paymaster(0x6AD3F2)", "0x6AD3F269d041dE5572771c7050e4F3741d943323"],
];
const REVOKE: Array<[string, string]> = [
  ["FeeRouter(newest)", "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090"],
  ["FeeRouter(launch)", "0xb992434D77F1D7c7d235e1caa04b713A9ADeAAcc"],
  ["GasRelayerV2(corrected)", "0x64D160b7E91e78e52dFc0e8829640E32A919164C"],
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!process.argv.includes("--broadcast")) throw new Error("Missing --broadcast");
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  if (!privateKey) throw new Error("DEPLOYER_PRIVATE_KEY missing");
  const provider = new ethers.JsonRpcProvider(ARC_RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const wallet = new ethers.Wallet(privateKey, provider);
  const me = ethers.getAddress(wallet.address);

  // Explicit nonce tracking avoids the stale-pending-nonce desync seen on Arc.
  let nonce = await provider.getTransactionCount(me, "latest");
  console.log(`start nonce=${nonce}`);

  async function send(to: string, data: string, desc: string) {
    const tx = await wallet.sendTransaction({ to, data, nonce: nonce++ });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${desc} reverted`);
    await sleep(200);
    return { hash: tx.hash, block: receipt.blockNumber };
  }

  const out: any = existsSync(JOURNAL) ? JSON.parse(readFileSync(JOURNAL, "utf8")) : { results: [] };
  out.followUpResults = out.followUpResults ?? [];

  for (const [label, address] of CONTROL_TESTS) {
    const c = new ethers.Contract(address, ADMIN, wallet);
    const entry: any = { contract: label, address, action: "pause() then unpause()", functional: false };
    try {
      const before = await c.paused();
      entry.pauseTx = (await send(address, c.interface.encodeFunctionData("pause"), `${label} pause`)).hash;
      const mid = await c.paused();
      entry.unpauseTx = (await send(address, c.interface.encodeFunctionData("unpause"), `${label} unpause`)).hash;
      const after = await c.paused();
      entry.pausedBefore = before; entry.pausedAfterPause = mid; entry.pausedAfterUnpause = after;
      entry.verdict = (!before && mid && !after) ? "PASS" : "state verification failed";
    } catch (e: any) {
      entry.verdict = "ERROR"; entry.error = String(e?.message ?? e).slice(0, 200);
    }
    out.followUpResults.push(entry); console.log(JSON.stringify(entry));
    writeFileSync(JOURNAL, `${JSON.stringify(out, null, 2)}\n`, "utf8");
  }

  const usdc = new ethers.Contract(USDC, ERC20, wallet);
  out.revokedAllowances = out.revokedAllowances ?? {};
  for (const [label, address] of REVOKE) {
    const remaining = BigInt(await usdc.allowance(me, address));
    if (remaining > 0n) {
      const data = usdc.interface.encodeFunctionData("approve", [address, 0n]);
      const r = await send(USDC, data, `revoke ${label}`);
      out.revokedAllowances[label] = r.hash;
      console.log(`revoked ${label}: ${r.hash}`);
    } else {
      console.log(`allowance already zero: ${label}`);
    }
  }
  writeFileSync(JOURNAL, `${JSON.stringify(out, null, 2)}\n`, "utf8");
  const bal = await usdc.balanceOf(me);
  console.log(`USDC: ${(Number(bal) / 1e6).toFixed(6)}  Journal: ${JOURNAL}`);
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
