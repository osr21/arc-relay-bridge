import assert from "node:assert/strict";
import test from "node:test";
import {
  MAINNET_CHAINS,
  MAINNET_IRIS_API,
  MAINNET_RELEASE,
  TESTNET_IRIS_API,
  assertMainnetFeatureEnabled,
  isMainnetChainId,
  parseNetworkEnvironment,
  type MainnetFeature,
} from "./mainnet";

test("mainnet network profile contains exactly Arc and Base with correct native/token units", () => {
  assert.deepEqual(Object.values(MAINNET_CHAINS).map((chain) => chain.id), [5042, 8453]);
  for (const chain of Object.values(MAINNET_CHAINS)) {
    assert.equal(Number.parseInt(chain.hexId, 16), chain.id);
    assert.equal(chain.nativeCurrency.decimals, 18);
    assert.equal(chain.cctpVersion, 2);
    assert.equal(chain.minFinalityThreshold, 2000);
    assert(!chain.rpcUrl.includes("testnet") && !chain.rpcUrl.includes("sepolia"));
    assert(!("gasRelayerAddress" in chain));
  }
  assert.equal(MAINNET_CHAINS.ARC_MAINNET.nativeCurrency.symbol, "USDC");
  assert.equal(MAINNET_CHAINS.BASE_MAINNET.nativeCurrency.symbol, "ETH");
  assert.equal(MAINNET_CHAINS.ARC_MAINNET.cctpDomain, 26);
  assert.equal(MAINNET_CHAINS.BASE_MAINNET.cctpDomain, 6);
});

test("testnet chain IDs and sandbox endpoints cannot be mistaken for mainnet", () => {
  for (const chainId of [5042002, 84532, 11155111, 43113, NaN]) {
    assert.equal(isMainnetChainId(chainId), false);
  }
  assert.equal(isMainnetChainId(5042), true);
  assert.equal(isMainnetChainId(8453), true);
  assert.equal(MAINNET_IRIS_API, "https://iris-api.circle.com");
  assert.notEqual(MAINNET_IRIS_API, TESTNET_IRIS_API);
});

test("environment parsing is strict with a mainnet preparation default", () => {
  for (const value of [undefined, null, "", "mainnet"]) {
    assert.equal(parseNetworkEnvironment(value), "mainnet");
  }
  assert.equal(parseNetworkEnvironment("testnet"), "testnet");
  for (const value of ["production", "Mainnet", "mainet", false, 5042, {}]) {
    assert.throws(() => parseNetworkEnvironment(value), /must be mainnet or testnet/);
  }
});

test("no mainnet signing capability is accidentally enabled before launch", () => {
  assert.equal(MAINNET_RELEASE.live, false);
  assert.equal(MAINNET_RELEASE.stage, "preparing");
  for (const feature of Object.keys(MAINNET_RELEASE.features) as MainnetFeature[]) {
    assert.equal(MAINNET_RELEASE.features[feature].enabled, false);
    assert.throws(() => assertMainnetFeatureEnabled(feature));
  }
  assert.match(MAINNET_RELEASE.features.yield.reason, /real yield strategy/);
});