import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers } from "ethers";
// solc does not publish TypeScript declarations.
// @ts-ignore
import solc from "solc";

const ROOT = resolve(import.meta.dirname, "../..");
const SOURCE_FILE = "GasRelayerV2.sol";
const CONTRACT_NAME = "GasRelayerV2";
const CONTRACT_ADDRESS = "0x8d4B57eD464df10414Dde3ADC2E403a01ebc50d8";
const DEPLOYMENT_TX = "0xd6cdc98904300810a190005c5a82d9bacadce435c01974bf71f9c3a47f6d013b";
const RPC_URL = "https://rpc.mainnet.arc.io";
const OUTPUT = resolve(ROOT, "deployments/gas-relayer-v2-arc-mainnet-verification.json");
const STANDARD_INPUT_OUTPUT = resolve(ROOT, "deployments/gas-relayer-v2-arc-mainnet-standard-input.json");

async function main(): Promise<void> {
  const source = readFileSync(resolve(ROOT, "contracts", SOURCE_FILE), "utf8");
  const standardJsonInput = {
    language: "Solidity",
    sources: {
      [SOURCE_FILE]: { content: source },
    },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      outputSelection: {
        "*": {
          "*": ["abi", "metadata", "evm.bytecode.object", "evm.deployedBytecode.object"],
        },
      },
    },
  };

  const compilation = JSON.parse(solc.compile(JSON.stringify(standardJsonInput))) as {
    errors?: Array<{ severity?: string; formattedMessage?: string }>;
    contracts?: Record<string, Record<string, {
      abi: ethers.InterfaceAbi;
      evm: { bytecode: { object: string }; deployedBytecode: { object: string } };
    }>>;
  };
  const errors = (compilation.errors ?? []).filter((entry) => entry.severity === "error");
  if (errors.length) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  const artifact = compilation.contracts?.[SOURCE_FILE]?.[CONTRACT_NAME];
  if (!artifact) throw new Error("GasRelayerV2 compilation output is missing");

  const creationBytecode = `0x${artifact.evm.bytecode.object}`;
  const compiledRuntimeTemplate = `0x${artifact.evm.deployedBytecode.object}`;
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const [network, transaction, receipt, runtimeCode] = await Promise.all([
    provider.getNetwork(),
    provider.getTransaction(DEPLOYMENT_TX),
    provider.getTransactionReceipt(DEPLOYMENT_TX),
    provider.getCode(CONTRACT_ADDRESS),
  ]);
  if (network.chainId !== 5042n) throw new Error(`Unexpected chain ${network.chainId}`);
  if (!transaction || !receipt || receipt.status !== 1) throw new Error("Deployment transaction is missing or failed");
  if (ethers.getAddress(receipt.contractAddress ?? ethers.ZeroAddress) !== ethers.getAddress(CONTRACT_ADDRESS)) {
    throw new Error("Deployment receipt contract address mismatch");
  }
  if (!transaction.data.toLowerCase().startsWith(creationBytecode.toLowerCase())) {
    throw new Error("Deployment input does not start with the freshly compiled creation bytecode");
  }
  const constructorArguments = `0x${transaction.data.slice(creationBytecode.length)}`;
  const constructorInputs = new ethers.Interface(artifact.abi).deploy.inputs;
  if (constructorInputs.length === 0) throw new Error("Constructor ABI is missing");
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
    constructorInputs.map((input) => input.type),
    constructorArguments,
  );
  const contract = new ethers.Contract(CONTRACT_ADDRESS, artifact.abi, provider);
  const [usdc, messageTransmitter, feeRecipient, relayFee, owner] = await Promise.all([
    contract.usdc(),
    contract.messageTransmitter(),
    contract.feeRecipient(),
    contract.relayFee(),
    contract.owner(),
  ]);
  const expected = [usdc, messageTransmitter, feeRecipient, relayFee];
  for (let index = 0; index < expected.length; index++) {
    const type = constructorInputs[index].type;
    if (type === "address") {
      if (ethers.getAddress(String(decoded[index])) !== ethers.getAddress(String(expected[index]))) {
        throw new Error(`Constructor address argument ${index} mismatch`);
      }
    } else if (BigInt(decoded[index]) !== BigInt(expected[index])) {
      throw new Error(`Constructor numeric argument ${index} mismatch`);
    }
  }
  if (ethers.getAddress(transaction.from) !== ethers.getAddress(String(owner))) {
    throw new Error("Deployment sender does not match current owner");
  }

  const bundle = {
    schemaVersion: 1,
    network: "Arc Mainnet",
    chainId: 5042,
    explorerUrl: `https://explorer.arc.io/address/${CONTRACT_ADDRESS}`,
    contractAddress: CONTRACT_ADDRESS,
    deploymentTransaction: DEPLOYMENT_TX,
    contractName: CONTRACT_NAME,
    fullyQualifiedName: `${SOURCE_FILE}:${CONTRACT_NAME}`,
    compilerVersion: solc.version(),
    licenseType: "MIT",
    optimization: { enabled: true, runs: 200 },
    evmVersion: "paris",
    constructorArguments,
    sourceHash: ethers.keccak256(ethers.toUtf8Bytes(source)),
    creationBytecodeHash: ethers.keccak256(creationBytecode),
    runtimeTemplateHash: ethers.keccak256(compiledRuntimeTemplate),
    runtimeBytecodeHash: ethers.keccak256(runtimeCode),
    standardJsonInput,
  };

  mkdirSync(resolve(ROOT, "deployments"), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  writeFileSync(STANDARD_INPUT_OUTPUT, `${JSON.stringify(standardJsonInput, null, 2)}\n`, "utf8");
  console.log(`Verified bundle written to ${OUTPUT}`);
  console.log(`Standard JSON input written to ${STANDARD_INPUT_OUTPUT}`);
  console.log(`Compiler: ${bundle.compilerVersion}`);
  console.log(`Runtime hash: ${bundle.runtimeBytecodeHash}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});