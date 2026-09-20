/**
 * One-purpose Arc Mainnet deployment for GasRelayerV2 and FeeRouter.
 *
 * This script compiles the current Solidity source, pins chain/CCTP settings,
 * verifies every constructor value after mining, and writes a public manifest.
 * It never prints private keys or the configured fee-recipient address.
 *
 * Usage:
 *   pnpm --filter @workspace/scripts exec tsx src/deployArcMainnet.ts --confirm-mainnet
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";
// solc does not publish TypeScript declarations.
// @ts-ignore
import solc from "solc";

const ROOT = resolve(import.meta.dirname, "../..");
const RPC_URL = "https://rpc.mainnet.arc.io";
const CHAIN_ID = 5042;
const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN_MESSENGER = "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d";
const MESSAGE_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";
const FEE_ROUTER_BPS = 1n;
const RELAY_FEE = 50_000n; // 0.05 USDC
const OUTPUT = resolve(ROOT, "deployments/arc-mainnet-contracts.json");

type Compiled = {
  abi: ethers.InterfaceAbi;
  bytecode: string;
  sourceHash: string;
  creationBytecodeHash: string;
};

interface DeploymentRecord {
  address: string;
  deploymentTxHash: string;
  status: "broadcast" | "verified";
  blockNumber?: number;
  runtimeCodeHash?: string;
  protocolVersion?: string;
  relayFeeUnits?: string;
  relayFeeUsdc?: string;
  feeBps?: number;
  feePercent?: string;
  paused?: boolean;
}

interface Manifest {
  chainId: number;
  network: string;
  deployer: string;
  feeRecipientHash: string;
  compiler: string;
  optimizerRuns: number;
  evmVersion: string;
  sourceHashes: Record<string, string>;
  creationBytecodeHashes: Record<string, string>;
  contracts: {
    GasRelayerV2?: DeploymentRecord;
    FeeRouter?: DeploymentRecord;
  };
}

function compile(file: string, contractName: string): Compiled {
  const source = readFileSync(resolve(ROOT, "contracts", file), "utf8");
  const input = {
    language: "Solidity",
    sources: { [file]: { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>;
    contracts?: Record<string, Record<string, { abi: ethers.InterfaceAbi; evm: { bytecode: { object: string } } }>>;
  };
  const errors = (output.errors ?? []).filter((entry) => entry.severity === "error");
  if (errors.length) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  const artifact = output.contracts?.[file]?.[contractName];
  if (!artifact?.evm.bytecode.object) throw new Error(`No bytecode produced for ${contractName}`);
  const bytecode = `0x${artifact.evm.bytecode.object}`;
  if (!bytecode.startsWith("0x60a0")) {
    throw new Error(`${contractName} has unexpected constructor prefix ${bytecode.slice(0, 6)}; expected 0x60a0`);
  }
  return {
    abi: artifact.abi,
    bytecode,
    sourceHash: ethers.keccak256(ethers.toUtf8Bytes(source)),
    creationBytecodeHash: ethers.keccak256(bytecode),
  };
}

function saveManifest(data: Manifest): void {
  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function loadManifest(deployer: string, feeRecipientHash: string, artifacts: Record<string, Compiled>): Manifest {
  if (existsSync(OUTPUT)) {
    const existing = JSON.parse(readFileSync(OUTPUT, "utf8")) as Manifest;
    if (
      existing.chainId !== CHAIN_ID ||
      ethers.getAddress(existing.deployer) !== ethers.getAddress(deployer) ||
      existing.feeRecipientHash !== feeRecipientHash ||
      existing.sourceHashes?.GasRelayerV2 !== artifacts.GasRelayerV2.sourceHash ||
      existing.sourceHashes?.FeeRouter !== artifacts.FeeRouter.sourceHash
    ) {
      throw new Error("Existing deployment journal does not match this deployer, recipient, or source");
    }
    return existing;
  }
  return {
    chainId: CHAIN_ID,
    network: "Arc Mainnet",
    deployer,
    feeRecipientHash,
    compiler: "solc 0.8.20",
    optimizerRuns: 200,
    evmVersion: "paris",
    sourceHashes: {
      GasRelayerV2: artifacts.GasRelayerV2.sourceHash,
      FeeRouter: artifacts.FeeRouter.sourceHash,
    },
    creationBytecodeHashes: {
      GasRelayerV2: artifacts.GasRelayerV2.creationBytecodeHash,
      FeeRouter: artifacts.FeeRouter.creationBytecodeHash,
    },
    contracts: {},
  };
}

function assertAddress(actual: string, expected: string, label: string): void {
  if (ethers.getAddress(actual) !== ethers.getAddress(expected)) {
    throw new Error(`${label} verification failed`);
  }
}

async function readContract(contract: ethers.BaseContract, functionName: string): Promise<unknown> {
  return contract.getFunction(functionName).staticCall();
}

async function waitForJournaledReceipt(
  provider: ethers.JsonRpcProvider,
  record: DeploymentRecord,
): Promise<ethers.TransactionReceipt> {
  const receipt = await provider.getTransactionReceipt(record.deploymentTxHash)
    ?? await provider.waitForTransaction(record.deploymentTxHash, 1, 120_000);
  if (!receipt) throw new Error(`Transaction ${record.deploymentTxHash} is still pending; rerun to reconcile`);
  if (receipt.status !== 1) throw new Error(`Transaction ${record.deploymentTxHash} reverted; journal retained`);
  if (receipt.contractAddress && ethers.getAddress(receipt.contractAddress) !== ethers.getAddress(record.address)) {
    throw new Error("Journaled deployment address does not match the receipt");
  }
  return receipt;
}

async function main(): Promise<void> {
  if (!process.argv.includes("--confirm-mainnet")) {
    throw new Error("Refusing to deploy without --confirm-mainnet");
  }
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  const feeRecipient = process.env.FEE_RECIPIENT;
  if (!privateKey) throw new Error("DEPLOYER_PRIVATE_KEY is not configured");
  if (!feeRecipient || !ethers.isAddress(feeRecipient)) {
    throw new Error("FEE_RECIPIENT is not configured as a valid address");
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== CHAIN_ID) throw new Error(`Wrong chain: ${network.chainId}`);
  const wallet = new ethers.Wallet(privateKey, provider);
  const deployer = await wallet.getAddress();
  const balance = await provider.getBalance(deployer);

  const gasRelayerArtifact = compile("GasRelayerV2.sol", "GasRelayerV2");
  const feeRouterArtifact = compile("FeeRouter.sol", "FeeRouter");
  const artifacts = { GasRelayerV2: gasRelayerArtifact, FeeRouter: feeRouterArtifact };
  const feeRecipientHash = ethers.keccak256(ethers.solidityPacked(["address"], [feeRecipient]));
  const manifest = loadManifest(deployer, feeRecipientHash, artifacts);
  saveManifest(manifest);

  // Exact-argument, read-only preflight immediately before signing.
  const [usdcCode, messengerCode, transmitterCode] = await Promise.all([
    provider.getCode(USDC),
    provider.getCode(TOKEN_MESSENGER),
    provider.getCode(MESSAGE_TRANSMITTER),
  ]);
  if ([usdcCode, messengerCode, transmitterCode].some((code) => code === "0x")) {
    throw new Error("Pinned Arc/Circle contract code is missing");
  }
  const usdcContract = new ethers.Contract(USDC, [
    "function decimals() view returns (uint8)",
    "function symbol() view returns (string)",
  ], provider);
  const transmitterContract = new ethers.Contract(
    MESSAGE_TRANSMITTER,
    ["function localDomain() view returns (uint32)"],
    provider,
  );
  const messengerContract = new ethers.Contract(
    TOKEN_MESSENGER,
    ["function localMessageTransmitter() view returns (address)"],
    provider,
  );
  const [decimals, symbol, domain, linkedTransmitter] = await Promise.all([
    usdcContract.decimals(),
    usdcContract.symbol(),
    transmitterContract.localDomain(),
    messengerContract.localMessageTransmitter(),
  ]);
  if (Number(decimals) !== 6 || String(symbol) !== "USDC" || Number(domain) !== 26) {
    throw new Error("Arc USDC/CCTP metadata verification failed");
  }
  assertAddress(String(linkedTransmitter), MESSAGE_TRANSMITTER, "TokenMessenger transmitter linkage");

  const gasRelayerFactory = new ethers.ContractFactory(gasRelayerArtifact.abi, gasRelayerArtifact.bytecode, wallet);
  const feeRouterFactory = new ethers.ContractFactory(feeRouterArtifact.abi, feeRouterArtifact.bytecode, wallet);
  const [gasRelayerRequest, feeRouterRequest, feeData] = await Promise.all([
    gasRelayerFactory.getDeployTransaction(USDC, MESSAGE_TRANSMITTER, feeRecipient, RELAY_FEE),
    feeRouterFactory.getDeployTransaction(feeRecipient, FEE_ROUTER_BPS, USDC, TOKEN_MESSENGER),
    provider.getFeeData(),
  ]);
  const [gasRelayerGas, feeRouterGas] = await Promise.all([
    provider.estimateGas({ ...gasRelayerRequest, from: deployer }),
    provider.estimateGas({ ...feeRouterRequest, from: deployer }),
  ]);
  const feeCap = feeData.maxFeePerGas ?? feeData.gasPrice;
  if (feeCap === null) throw new Error("Arc RPC did not provide a usable transaction fee cap");
  const remainingGas = (manifest.contracts.GasRelayerV2 ? 0n : gasRelayerGas)
    + (manifest.contracts.FeeRouter ? 0n : feeRouterGas);
  const required = (remainingGas * feeCap * 130n) / 100n + ethers.parseEther("0.02");
  if (balance < required) throw new Error("Deployer balance is below deployment estimate plus reserve");
  console.log(`Exact preflight passed; remaining gas estimate: ${remainingGas}`);

  let gasRelayerRecord = manifest.contracts.GasRelayerV2;
  if (!gasRelayerRecord) {
    console.log("Broadcasting GasRelayerV2 deployment...");
    const deployment = await gasRelayerFactory.deploy(USDC, MESSAGE_TRANSMITTER, feeRecipient, RELAY_FEE);
    const transaction = deployment.deploymentTransaction();
    if (!transaction) throw new Error("GasRelayerV2 deployment transaction unavailable");
    gasRelayerRecord = {
      address: await deployment.getAddress(),
      deploymentTxHash: transaction.hash,
      status: "broadcast",
      relayFeeUnits: RELAY_FEE.toString(),
      relayFeeUsdc: "0.05",
      paused: false,
    };
    manifest.contracts.GasRelayerV2 = gasRelayerRecord;
    saveManifest(manifest);
  } else {
    console.log("Reconciling journaled GasRelayerV2 deployment...");
  }
  const gasRelayerReceipt = await waitForJournaledReceipt(provider, gasRelayerRecord);
  const gasRelayerCode = await provider.getCode(gasRelayerRecord.address);
  if (gasRelayerCode === "0x") throw new Error("GasRelayerV2 has no runtime code");
  const gasRelayer = new ethers.Contract(gasRelayerRecord.address, gasRelayerArtifact.abi, provider);
  assertAddress(String(await readContract(gasRelayer, "usdc")), USDC, "GasRelayerV2 USDC");
  assertAddress(String(await readContract(gasRelayer, "messageTransmitter")), MESSAGE_TRANSMITTER, "GasRelayerV2 transmitter");
  assertAddress(String(await readContract(gasRelayer, "owner")), deployer, "GasRelayerV2 owner");
  assertAddress(String(await readContract(gasRelayer, "feeRecipient")), feeRecipient, "GasRelayerV2 fee recipient");
  if (BigInt(String(await readContract(gasRelayer, "relayFee"))) !== RELAY_FEE) throw new Error("GasRelayerV2 fee verification failed");
  if (Boolean(await readContract(gasRelayer, "paused"))) throw new Error("GasRelayerV2 unexpectedly paused");
  gasRelayerRecord.status = "verified";
  gasRelayerRecord.blockNumber = gasRelayerReceipt.blockNumber;
  gasRelayerRecord.runtimeCodeHash = ethers.keccak256(gasRelayerCode);
  gasRelayerRecord.protocolVersion = String(await readContract(gasRelayer, "protocolVersion"));
  saveManifest(manifest);
  console.log(`GasRelayerV2 verified: ${gasRelayerRecord.address}`);

  let feeRouterRecord = manifest.contracts.FeeRouter;
  if (!feeRouterRecord) {
    console.log("Broadcasting FeeRouter deployment...");
    const deployment = await feeRouterFactory.deploy(feeRecipient, FEE_ROUTER_BPS, USDC, TOKEN_MESSENGER);
    const transaction = deployment.deploymentTransaction();
    if (!transaction) throw new Error("FeeRouter deployment transaction unavailable");
    feeRouterRecord = {
      address: await deployment.getAddress(),
      deploymentTxHash: transaction.hash,
      status: "broadcast",
      feeBps: Number(FEE_ROUTER_BPS),
      feePercent: "0.01",
      paused: false,
    };
    manifest.contracts.FeeRouter = feeRouterRecord;
    saveManifest(manifest);
  } else {
    console.log("Reconciling journaled FeeRouter deployment...");
  }
  const feeRouterReceipt = await waitForJournaledReceipt(provider, feeRouterRecord);
  const feeRouterCode = await provider.getCode(feeRouterRecord.address);
  if (feeRouterCode === "0x") throw new Error("FeeRouter has no runtime code");
  const feeRouter = new ethers.Contract(feeRouterRecord.address, feeRouterArtifact.abi, provider);
  assertAddress(String(await readContract(feeRouter, "usdc")), USDC, "FeeRouter USDC");
  assertAddress(String(await readContract(feeRouter, "tokenMessenger")), TOKEN_MESSENGER, "FeeRouter TokenMessenger");
  assertAddress(String(await readContract(feeRouter, "owner")), deployer, "FeeRouter owner");
  assertAddress(String(await readContract(feeRouter, "feeRecipient")), feeRecipient, "FeeRouter fee recipient");
  if (BigInt(String(await readContract(feeRouter, "feeBps"))) !== FEE_ROUTER_BPS) throw new Error("FeeRouter fee verification failed");
  if (Boolean(await readContract(feeRouter, "paused"))) throw new Error("FeeRouter unexpectedly paused");
  feeRouterRecord.status = "verified";
  feeRouterRecord.blockNumber = feeRouterReceipt.blockNumber;
  feeRouterRecord.runtimeCodeHash = ethers.keccak256(feeRouterCode);
  saveManifest(manifest);
  console.log(`FeeRouter verified: ${feeRouterRecord.address}`);
  console.log(`Manifest written: ${OUTPUT}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});