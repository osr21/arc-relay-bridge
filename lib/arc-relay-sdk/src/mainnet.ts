/**
 * Public mainnet configuration. Mainnet addresses must never be populated from
 * the testnet deployment manifests, even when Circle uses the same domain IDs.
 * Official sources are recorded in docs/mainnet-preflight.md.
 */
import manifest from "./mainnet-manifest.json";
export type NetworkEnvironment = "mainnet" | "testnet";
export type MainnetFeature = "bridge" | "relay" | "gasless" | "refuel" | "yield";

export const MAINNET_IRIS_API = "https://iris-api.circle.com";
export const TESTNET_IRIS_API = "https://iris-api-sandbox.circle.com";
export const MAINNET_CCTP = {
  tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
  messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
} as const;

/** ERC-4337 v0.7 EntryPoint used by Base and Arc mainnet deployments. */
export const MAINNET_ENTRY_POINT_V07 =
  "0x0000000071727De22E5E9d8BAf0edAc6f37da032" as const;
export const MAINNET_AA = {
  entryPoint: MAINNET_ENTRY_POINT_V07,
  chains: {
    arc: { chainId: 5042, bundlerNetwork: "arc-mainnet" },
    base: { chainId: 8453, bundlerNetwork: "base-mainnet" },
  },
} as const;

export const MAINNET_CHAINS = {
  ARC_MAINNET: {
    id: 5042,
    hexId: "0x13b2",
    name: "Arc Mainnet",
    shortName: "Arc",
    rpcUrl: "https://rpc.mainnet.arc.io",
    rpcFallbacks: [] as string[],
    explorerUrl: "https://explorer.arc.io",
    cctpDomain: 26,
    usdcAddress: "0x3600000000000000000000000000000000000000",
    gasRelayer: "0x64D160b7E91e78e52dFc0e8829640E32A919164C",
    ...MAINNET_CCTP,
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    isArc: true,
    cctpVersion: 2 as const,
    minFinalityThreshold: 2000,
    logoColor: "#354457",
  },
  BASE_MAINNET: {
    id: 8453,
    hexId: "0x2105",
    name: "Base Mainnet",
    shortName: "Base",
    rpcUrl: "https://mainnet.base.org",
    rpcFallbacks: [] as string[],
    explorerUrl: "https://basescan.org",
    cctpDomain: 6,
    usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    gasRelayer: "0xD9829BcF70b814b8d0e746e383aBD5e3B512E620",
    ...MAINNET_CCTP,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    isArc: false,
    cctpVersion: 2 as const,
    minFinalityThreshold: 2000,
    logoColor: "#0052FF",
  },
} as const;

/**
 * Fail closed until a reviewed deployment manifest and operational checks exist.
 * There is intentionally no environment-variable switch that unlocks payments.
 * Yield is a separate product decision, not part of eventual bridge activation.
 */
export const MAINNET_RELEASE = {
  environment: "mainnet" as const,
  stage: "live" as const,
  live: true,
  features: {
    bridge: { enabled: true, reason: "Arc and Base mainnet CCTP V2 bridge routes are certified for relay-only launch." },
    relay: { enabled: true, reason: "Corrected paired relays passed standard-finality canaries in both directions." },
    gasless: { enabled: false, reason: "Mainnet bundler support, paymaster review and sponsorship funding are pending." },
    refuel: { enabled: false, reason: "Mainnet payout verification, durable payment processing and liquidity are pending." },
    yield: { enabled: false, reason: "Yield is disabled until a real yield strategy is selected. Simulated vaults are testnet-only." },
  } satisfies Record<MainnetFeature, { enabled: boolean; reason: string }>,
};

export type MainnetManifest = typeof manifest;

/** Validate the checked-in manifest before exposing its profile to consumers. */
export function validateMainnetManifest(value: unknown): asserts value is MainnetManifest {
  if (!value || typeof value !== "object") throw new Error("Invalid mainnet manifest.");
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 2 || record.environment !== "mainnet" || record.status !== "certified") {
    throw new Error("Mainnet manifest must be a certified mainnet manifest.");
  }
  const chains = record.chains;
  if (!chains || typeof chains !== "object" || !("arc" in chains) || !("base" in chains)) {
    throw new Error("Mainnet manifest must contain Arc and Base profiles.");
  }
  const profiles = chains as Record<string, unknown>;
  for (const [name, expectedId, expectedDomain] of [["arc", 5042, 26], ["base", 8453, 6] as const]) {
    const profile = profiles[name];
    if (!profile || typeof profile !== "object") throw new Error(`Invalid ${name} mainnet profile.`);
    const item = profile as Record<string, unknown>;
    if (item.id !== expectedId || item.cctpDomain !== expectedDomain ||
        typeof item.rpcUrl !== "string" || !item.rpcUrl.startsWith("https://") ||
        typeof item.explorerUrl !== "string" ||
        typeof item.usdcAddress !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(item.usdcAddress) ||
        typeof item.tokenMessenger !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(item.tokenMessenger) ||
        typeof item.messageTransmitter !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(item.messageTransmitter) ||
        typeof item.gasRelayer !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(item.gasRelayer) ||
        item.accountAbstraction !== null ||
        /testnet|sepolia|sandbox/i.test(`${item.rpcUrl} ${item.explorerUrl}`)) {
      throw new Error(`Mainnet ${name} profile is not schema-valid or contains testnet addresses.`);
    }
  }
  const capabilities = record.capabilities;
  const names = ["bridge", "relay", "gasless", "refuel", "yield"];
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error("Mainnet capabilities are missing.");
  }
  const enabled = capabilities as Record<string, unknown>;
  if (enabled.bridge !== true || enabled.relay !== true ||
      names.filter((name) => name !== "bridge" && name !== "relay").some((name) => enabled[name] !== false)) {
    throw new Error("Mainnet manifest must enable only the certified bridge and relay capabilities.");
  }
}

validateMainnetManifest(manifest);
export const MAINNET_MANIFEST = manifest;

export function isMainnetChainId(chainId: number): boolean {
  return Object.values(MAINNET_CHAINS).some((chain) => chain.id === chainId);
}

export function assertMainnetFeatureEnabled(feature: MainnetFeature): void {
  const capability = MAINNET_RELEASE.features[feature];
  if (!capability.enabled) throw new Error(capability.reason);
}

export function parseNetworkEnvironment(value: unknown): NetworkEnvironment {
  if (value === undefined || value === null || value === "" || value === "mainnet") return "mainnet";
  if (value === "testnet") return "testnet";
  throw new Error("Network environment must be mainnet or testnet.");
}