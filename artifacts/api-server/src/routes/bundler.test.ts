import assert from "node:assert/strict";
import test from "node:test";
import { validateBundlerRequest } from "./bundler";

const entryPoint = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const operation = {
  sender: "0x0000000000000000000000000000000000000001",
  nonce: "0x0",
  callData: "0x",
  accountGasLimits: "0x00000000000000000000000000000001",
  preVerificationGas: "0x1",
  gasFees: "0x00000000000000000000000000000001",
  paymasterAndData: "0x",
  signature: "0x",
};

test("v0.7 standard methods require EntryPoint as the second parameter", () => {
  assert.equal(validateBundlerRequest({
    jsonrpc: "2.0",
    method: "eth_estimateUserOperationGas",
    params: [operation, entryPoint],
  }), null);
  assert.match(String(validateBundlerRequest({
    jsonrpc: "2.0",
    method: "eth_estimateUserOperationGas",
    params: [entryPoint, operation],
  })), /second parameter/);
});

test("compressed, paymaster, and sponsored operations fail closed", () => {
  assert.match(String(validateBundlerRequest({
    jsonrpc: "2.0",
    method: "pimlico_sendCompressedUserOperation",
    params: [],
  })), /Method not allowed/);
  assert.match(String(validateBundlerRequest({
    jsonrpc: "2.0",
    method: "pm_getPaymasterData",
    params: [],
  })), /Method not allowed/);
  assert.match(String(validateBundlerRequest({
    jsonrpc: "2.0",
    method: "eth_sendUserOperation",
    params: [{ ...operation, paymasterAndData: "0x1234" }, entryPoint],
  })), /not enabled/);
});