import {
  MAINNET_RELEASE,
  parseNetworkEnvironment,
  type MainnetFeature,
  type NetworkEnvironment,
} from "@workspace/arc-relay-sdk/mainnet";

/**
 * The default is deliberately mainnet preparation. Testnet is available only
 * through an explicit build-time environment, never through a UI control.
 */
export const NETWORK_ENV: NetworkEnvironment = parseNetworkEnvironment(
  import.meta.env.VITE_NETWORK_ENV
);
export const IS_MAINNET = NETWORK_ENV === "mainnet";

export const MAINNET_NOT_LIVE_REASON =
  "Mainnet launch is pending. No wallet request, approval, burn, relay, or payout is available.";

export function assertFeatureAvailable(feature: MainnetFeature): void {
  if (!IS_MAINNET) return;
  const capability = MAINNET_RELEASE.features[feature];
  if (!capability.enabled) throw new Error(capability.reason);
}

export interface NetworkStatus {
  environment: NetworkEnvironment;
  configurationValid: boolean;
  mainnet: typeof MAINNET_RELEASE;
  activeChains: Array<{ id: number }>;
}

/** Check that the API is serving the same explicitly selected environment. */
export async function assertBackendEnvironment(): Promise<void> {
  if (!IS_MAINNET) return;
  const response = await fetch("/api/network-status", { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error("Network status is unavailable; mainnet actions remain disabled.");
  const status = await response.json() as NetworkStatus;
  if (status.environment !== NETWORK_ENV) {
    throw new Error(`Network mismatch: this app is ${NETWORK_ENV}, but the API reports ${status.environment}.`);
  }
  if (!status.configurationValid) {
    throw new Error("The API network configuration is invalid; mainnet actions remain disabled.");
  }
  const chainIds = status.activeChains?.map((chain) => chain.id).sort((a, b) => a - b);
  if (!chainIds || chainIds.length !== 2 || chainIds[0] !== 5042 || chainIds[1] !== 8453) {
    throw new Error("The API is not configured for Arc Mainnet and Base Mainnet.");
  }
}