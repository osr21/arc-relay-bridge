import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";
// solc does not publish TypeScript declarations.
// @ts-ignore
import solc from "solc";

const ROOT = resolve(import.meta.dirname, "../..");
const RPC_URL = "https://rpc.mainnet.arc.io";

/**
 * Each deployment is pinned to the exact source/compiler configuration it was
 * built from. Living contracts/GasRelayerV2.sol is mutable and no longer
 * matches the older 0x8d4B57 deployment, so targets that predate it reuse the
 * source archived in their verification bundle instead.
 */
const TARGETS: Record<string, { file: string; name: string; base: string; address: string; tx: string; preferArchived: boolean }> = {
  GasRelayerV2: {
    file: "GasRelayerV2.sol",
    name: "GasRelayerV2",
    base: "gas-relayer-v2",
    address: "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8",
    tx: "0xd6cdc98904300810a190005c5a82d9bacadce435c01974bf71f9c3a47f6d013b",
    preferArchived: true,
  },
  FeeRouter: {
    file: "FeeRouter.sol",
    name: "FeeRouter",
    base: "feerouter",
    address: "0xf7082fB6Bdcfdd412984A047bdd22C8cebeb4090",
    tx: "0x1c0af91b23ec2fd52bdd9a265730f5f59e5d19cba1c4e5f954719133c7e6fcde",
    preferArchived: false,
  },
};

type StandardJsonInput = {
  language: string;
  sources: Record<string, { content: string }>;
  settings: Record<string, unknown>;
};

function buildInput(file: string): StandardJsonInput {
  const source = readFileSync(resolve(ROOT, "contracts", file), "utf8");
  return {
    language: "Solidity",
    sources: { [file]: { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      outputSelection: { "*": { "*": ["abi", "metadata", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
}

async function main() {
  const arg = process.argv.find((a) => a.startsWith("--contract="))?.split("=")[1];
  const names = arg ? [arg] : Object.keys(TARGETS);
  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { staticNetwork: true, batchMaxCount: 1 });
  const network = await provider.getNetwork();
  if (network.chainId !== 5042n) throw new Error(`Unexpected chain ${network.chainId}`);

  for (const key of names) {
    const t = TARGETS[key];
    if (!t) throw new Error(`Unknown contract ${key}`);

    const bundlePath = resolve(ROOT, `deployments/${t.base}-arc-mainnet-verification.json`);
    const inputPath = resolve(ROOT, `deployments/${t.base}-arc-mainnet-standard-input.json`);

    let standardJsonInput: StandardJsonInput;
    let archivedBundle: any = null;
    if (t.preferArchived) {
      if (!existsSync(bundlePath)) throw new Error(`${t.name}: no archived bundle at ${bundlePath} to pin the deployed source`);
      archivedBundle = JSON.parse(readFileSync(bundlePath, "utf8"));
      if (!archivedBundle?.standardJsonInput?.sources?.[t.file]) throw new Error(`${t.name}: archived bundle has no pinned source for ${t.file}`);
      standardJsonInput = archivedBundle.standardJsonInput as StandardJsonInput;
      console.log(`${t.name}: pinned to archived source in ${bundlePath}`);
    } else {
      standardJsonInput = buildInput(t.file);
    }

    const sourceHash = ethers.keccak256(ethers.toUtf8Bytes(standardJsonInput.sources[t.file].content));
    const compiled = JSON.parse(solc.compile(JSON.stringify(standardJsonInput)));
    const errors = (compiled.errors ?? []).filter((e: any) => e.severity === "error");
    if (errors.length) throw new Error(errors.map((e: any) => e.formattedMessage).join("\n"));
    const artifact = compiled.contracts[t.file][t.name];
    if (!artifact) throw new Error(`${t.name}: ${t.file} did not yield contract ${t.name}`);
    const creationBytecode = `0x${artifact.evm.bytecode.object}`;

    const [tx, receipt, runtimeCode] = await Promise.all([
      provider.getTransaction(t.tx),
      provider.getTransactionReceipt(t.tx),
      provider.getCode(t.address),
    ]);
    if (receipt && receipt.status !== 1) throw new Error("Deployment transaction failed");
    if (receipt && ethers.getAddress(receipt.contractAddress) !== ethers.getAddress(t.address)) throw new Error("Receipt address mismatch");
    if (runtimeCode === "0x") throw new Error("No runtime code at the recorded address");

    let constructorArguments: string;
    let deploymentInputVerified: boolean;
    if (tx) {
      if (!tx.data.toLowerCase().startsWith(creationBytecode.toLowerCase())) throw new Error("Deployment input does not start with compiled creation bytecode");
      constructorArguments = `0x${tx.data.slice(creationBytecode.length)}`;
      deploymentInputVerified = true;
    } else {
      // The public Arc RPC prunes older deployment transactions and receipts.
      // Fall back to the constructor arguments recorded in the archived bundle.
      if (!archivedBundle?.constructorArguments) throw new Error(`${t.name}: deployment transaction is not served by this RPC and no archived constructor arguments are available`);
      constructorArguments = String(archivedBundle.constructorArguments);
      deploymentInputVerified = false;
      console.warn(`${t.name}: deployment transaction is not served by this RPC; reusing archived constructor arguments`);
    }
    const inputs = new ethers.Interface(artifact.abi).deploy.inputs;
    const decoded = ethers.AbiCoder.defaultAbiCoder().decode(inputs.map((i: any) => i.type), constructorArguments);
    const contract = new ethers.Contract(t.address, artifact.abi, provider);

    const bundle = {
      schemaVersion: 1,
      network: "Arc Mainnet",
      chainId: 5042,
      explorerUrl: `https://explorer.arc.io/address/${t.address}`,
      contractAddress: t.address,
      deploymentTransaction: t.tx,
      contractName: t.name,
      fullyQualifiedName: `${t.file}:${t.name}`,
      compilerVersion: solc.version(),
      licenseType: "MIT",
      optimization: { enabled: true, runs: 200 },
      evmVersion: "paris",
      constructorArguments,
      decodedConstructorArguments: decoded.map((v: any) => (typeof v === "bigint" ? v.toString() : String(v))),
      deploymentInputVerified,
      sourceHash,
      creationBytecodeHash: ethers.keccak256(creationBytecode),
      runtimeBytecodeHash: ethers.keccak256(runtimeCode),
      liveGetterCheck: await (async () => {
        const out: Record<string, string> = {};
        for (const fn of ["owner", "pendingOwner", "usdc"]) {
          try { const v = await contract.getFunction(fn).staticCall(); out[fn] = typeof v === "bigint" ? v.toString() : String(v); } catch { /* absent on this contract */ }
        }
        return out;
      })(),
      standardJsonInput,
    };
    mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
    writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
    writeFileSync(inputPath, `${JSON.stringify(standardJsonInput, null, 2)}\n`, "utf8");
    console.log(`${t.name}: bundle=${bundlePath}`);
    console.log(`${t.name}: input=${inputPath}`);
    console.log(`${t.name}: constructorArgs=${(constructorArguments.length - 2) / 2} bytes, runtime=${bundle.runtimeBytecodeHash}`);
  }
}

void main().catch((e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
