import assert from "node:assert/strict";
import test from "node:test";
import {
  getRelayPrivateKey,
  isSupportedRelayChainId,
  MAINNET_RELAY_CHAIN_IDS,
} from "./relay";

test("production relay accepts only Arc and Base mainnet", () => {
  assert.deepEqual(MAINNET_RELAY_CHAIN_IDS, [5042, 8453]);
  assert.equal(isSupportedRelayChainId(5042), true);
  assert.equal(isSupportedRelayChainId(8453), true);
  for (const testnetId of [5042002, 11155111, 84532, 43113]) {
    assert.equal(isSupportedRelayChainId(testnetId), false);
  }
});

test("relay signer never falls back to the deployer credential", () => {
  assert.equal(
    getRelayPrivateKey({
      DEPLOYER_PRIVATE_KEY: "deployment-only",
      RELAYER_PRIVATE_KEY: undefined,
    }),
    undefined,
  );
  assert.equal(
    getRelayPrivateKey({
      DEPLOYER_PRIVATE_KEY: "deployment-only",
      RELAYER_PRIVATE_KEY: "relay-only",
    }),
    "relay-only",
  );
});