---
name: Circle TokenMessenger return-data ABI on Arc
description: Why decoding a return value from Circle's CCTP V2 depositForBurn* reverts on Arc, and the working pattern.
---

Declare Circle's CCTP V2 `depositForBurn` / `depositForBurnWithHook` interface with **no return value** (or call it at a low level). Do not assign or decode a nonce from the call.

**Why:** On Arc Mainnet the burn succeeds but returns empty data. An interface that declares `returns (uint64)` reverts while decoding that empty return and rolls the whole transaction back. Two on-chain observations support this: a relay declaration with no return executes normally and emits `MessageSent`, while contracts that declare `returns (uint64)` revert on every attempt. The earlier ethers-side symptom was `BAD_DATA` when decoding a successful raw call.

**How to apply:** Compare integration interfaces against Circle's current source before deploying, and keep the local test TokenMessenger returning no data so this mismatch is caught locally. Before broadcasting an Arc contract call, simulate it with a raw `eth_call` and read the revert reason: a return-ABI mismatch is one possible cause, not the only one, so confirm the actual cause rather than assuming every revert is this.
