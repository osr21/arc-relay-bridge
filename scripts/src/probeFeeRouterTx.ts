import { ethers } from "ethers";

const p = new ethers.JsonRpcProvider("https://rpc.mainnet.arc.io", undefined, { staticNetwork: true, batchMaxCount: 1 });
const tx = "0x1c0af91b23ec2fd52bdd9a265730f5f59e5d19cba1c4e5f954719133c7e6fcde";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e: any) {
      if (i >= 5) throw e;
      await sleep(1200 * i);
    }
  }
}

async function main() {
  const receipt = await retry(() => p.getTransactionReceipt(tx));
  console.log(`receipt: ${receipt ? `status=${receipt.status} block=${receipt.blockNumber} contract=${receipt.contractAddress}` : "null"}`);
  const transaction = await retry(() => p.getTransaction(tx));
  console.log(`transaction: ${transaction ? `nonce=${transaction.nonce} to=${transaction.to} dataLen=${transaction.data.length}` : "null"}`);
  const code = await retry(() => p.getCode("0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090"));
  console.log(`codeBytes: ${(code.length - 2) / 2}`);
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
