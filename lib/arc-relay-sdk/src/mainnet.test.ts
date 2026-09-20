import assert from "node:assert/strict";
import test from "node:test";
import {
  MAINNET_CHAINS,
  MAINNET_IRIS_API,
  MAINNET_RELEASE,
  MAINNET_MANIFEST,
  validateMainnetManifest,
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
   assert(/^0x[0-9a-fA-F]{40}$/.test(chain.gasRelayer));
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

test("mainnet release enables only the certified bridge and relay capabilities", () => {
  assert.equal(MAINNET_RELEASE.live, true);
  assert.equal(MAINNET_RELEASE.stage, "live");
  for (const feature of ["bridge", "relay"] as MainnetFeature[]) {
    assert.equal(MAINNET_RELEASE.features[feature].enabled, true);
    assert.doesNotThrow(() => assertMainnetFeatureEnabled(feature));
  }
  for (const feature of ["gasless", "refuel", "yield"] as MainnetFeature[]) {
    assert.equal(MAINNET_RELEASE.features[feature].enabled, false);
    assert.throws(() => assertMainnetFeatureEnabled(feature));
  }
  assert.match(MAINNET_RELEASE.features.yield.reason, /real yield strategy/);
});

test("mainnet manifest is certified and contains only mainnet deployment addresses", () => {
  validateMainnetManifest(MAINNET_MANIFEST);
  for (const chain of Object.values(MAINNET_MANIFEST.chains)) {
    assert.match(chain.usdcAddress, /^0x[0-9a-fA-F]{40}$/);
    assert.match(chain.tokenMessenger, /^0x[0-9a-fA-F]{40}$/);
    assert.match(chain.messageTransmitter, /^0x[0-9a-fA-F]{40}$/);
    assert.match(chain.gasRelayer, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(chain.accountAbstraction, null);
  }
});