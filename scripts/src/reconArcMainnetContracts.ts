import { ethers } from "ethers";

const p = new ethers.JsonRpcProvider("https://rpc.mainnet.arc.io", undefined, { staticNetwork: true, batchMaxCount: 1 });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (e: any) {
      const msg = String(e?.info?.error?.message ?? e?.message ?? e);
      if (!/rate limit|too many|429/i.test(msg) || attempt >= 6) throw e;
      await sleep(1500 * attempt);
    }
  }
}

const CANDIDATES: Array<{ label: string; address: string }> = [
  { label: "GasRelayerV2 (newest)", address: "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8" },
  { label: "FeeRouter (newest)", address: "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090" },
  { label: "Relay (corrected/repair)", address: "0x64D160b7E91e78e52dFc0e8829640E32A919164C" },
  { label: "Relay (launch v6)", address: "0xD52a7dd875821757440501afFC24Cf2623259AD8" },
  { label: "FeeRouter (launch)", address: "0xb992434D77F1D7c7d235e1caa04b713A9ADeAAcc" },
  { label: "Paymaster (launch)", address: "0x6AD3F269d041dE5572771c7050e4F3741d943323" },
  { label: "relay-repair-state a", address: "0xd22cf05bd686643d14c210e034f0cbefe8e27ef0" },
  { label: "relay-repair-state b", address: "0xa03eb6ab060b429c7081491c09be3ff4e4ef1d55" },
  { label: "canary-state a", address: "0x22de21f55f71688a19930a33c3f8a1fb166f6e82" },
  { label: "canary-state b", address: "0xf43e8432ab1dea3d9e36869aa10460d0219dcd0a" },
];

const COMMON = [
  "function owner() view returns(address)",
  "function pendingOwner() view returns(address)",
  "function paused() view returns(bool)",
  "function protocolVersion() view returns(string)",
  "function relayFee() view returns(uint256)",
  "function feeRecipient() view returns(address)",
  "function feeBps() view returns(uint256)",
  "function usdc() view returns(address)",
  "function messageTransmitter() view returns(address)",
  "function tokenMessenger() view returns(address)",
  "function counterpartRelay() view returns(address)",
  "function sourceDomain() view returns(uint32)",
  "function destinationDomain() view returns(uint32)",
  "function localDomain() view returns(uint32)",
];

async function main() {
  const net = await withRetry(() => p.getNetwork());
  console.log(`chainId=${net.chainId}`);
  const network = await withRetry(() => p.getBlockNumber());
  console.log(`block=${network}\n`);
  const out: any[] = [];
  for (const c of CANDIDATES) {
    const code = await withRetry(() => p.getCode(c.address));
    const entry: any = {
      label: c.label,
      address: ethers.getAddress(c.address),
      hasCode: code !== "0x",
      codeBytes: (code.length - 2) / 2,
      codeHash: code !== "0x" ? ethers.keccak256(code) : null,
    };
    if (code !== "0x") {
      const contract = new ethers.Contract(c.address, COMMON, p);
      for (const fn of ["owner", "pendingOwner", "paused", "protocolVersion", "relayFee", "feeRecipient", "feeBps", "usdc", "messageTransmitter", "tokenMessenger", "counterpartRelay", "sourceDomain", "destinationDomain"]) {
        try {
          const v = await withRetry(() => contract.getFunction(fn).staticCall());
          entry[fn] = typeof v === "bigint" ? v.toString() : String(v);
        } catch { /* getter absent */ }
        await sleep(120);
      }
      entry.nativeBalance = ethers.formatEther(await withRetry(() => p.getBalance(c.address)));
    }
    out.push(entry);
    await sleep(250);
  }
  console.log(JSON.stringify(out, null, 2));
}

void main().catch((e) => { console.error(e?.message ?? e); process.exitCode = 1; });
