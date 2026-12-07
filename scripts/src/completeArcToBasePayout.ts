import { ethers } from "ethers";

const BASE_RPC = "https://mainnet.base.org";
const IRIS = "https://iris-api.circle.com";
const ARC_DOMAIN = 26;
const BASE_RELAY = "0xD9829BcF70b814b8d0e746e383aBD5e3B512E620";
const ARC_BURN_TX = "0xa691fb9dba189d4ea079c730d8b40ccfed5c52e2224026fd5983dbb65da91a61";
const HOOK_RECIPIENT = "0xdb5019b8DfbccEF8906C39B16a4870082eAbBc4C";
const MAX_RELAY_FEE = 50_000n;

const RELAY_ABI = [
  "function relay(bytes,bytes,address,uint256)",
  "function relayFee() view returns(uint256)",
  "function paused() view returns(bool)",
  "event Relayed(address indexed recipient,uint256 grossAmount,uint256 fee)",
];
const USDC_ABI = ["function balanceOf(address) view returns(uint256)"];

async function main() {
  if (!process.argv.includes("--broadcast")) throw new Error("Missing --broadcast");
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (!key) throw new Error("DEPLOYER_PRIVATE_KEY missing");
  const provider = new ethers.JsonRpcProvider(BASE_RPC, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error(`Wrong chain ${net.chainId}`);
  const wallet = new ethers.Wallet(key, provider);
  const me = ethers.getAddress(wallet.address);
  const usdc = new ethers.Contract("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", USDC_ABI, provider);
  const relay = new ethers.Contract(BASE_RELAY, RELAY_ABI, wallet);

  const res = await fetch(`${IRIS}/v2/messages/${ARC_DOMAIN}?transactionHash=${ARC_BURN_TX}`);
  const data: any = await res.json();
  const msg = (data.messages ?? []).find((m: any) => m.status === "complete" && m.attestation && m.attestation !== "PENDING");
  if (!msg) throw new Error("No completed attestation returned by Iris");
  console.log(`attestation ready; relayFee=${await relay.relayFee()} paused=${await relay.paused()}`);

  const before = await usdc.balanceOf(me);
  const tx = await relay.relay(msg.message, msg.attestation, me, MAX_RELAY_FEE);
  console.log(`relay tx sent: ${tx.hash}`);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) throw new Error("Base relay failed");
  const after = await usdc.balanceOf(me);
  const events = (receipt.logs ?? []).flatMap((l: any) => {
    try { const p = relay.interface.parseLog(l); return p && p.name === "Relayed" ? [p] : []; } catch { return []; }
  });
  console.log(JSON.stringify({
    tx: tx.hash,
    block: receipt.blockNumber,
    baseUsdcBefore: before.toString(),
    baseUsdcAfter: after.toString(),
    relayer: events[0] ? {
      recipient: events[0].args.recipient,
      gross: events[0].args.grossAmount.toString(),
      fee: events[0].args.fee.toString(),
    } : null,
  }, null, 2));
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
