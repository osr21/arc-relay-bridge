---
name: Circle TokenMessenger hook return ABI
description: Current CCTP V2 hook burns return no data, unlike a legacy nonce-return assumption.
---

Declare the current Circle CCTP V2 `depositForBurnWithHook` interface with no
return value. Do not assign or decode a nonce from the call.

**Why:** Circle's current source and Arc implementation return empty data after a
successful hook burn. A Solidity interface declaring `returns (uint64)` reverts
during ABI decoding and rolls the entire transaction back.

**How to apply:** Compare integration interfaces to Circle's current source
before deployment, and ensure the test TokenMessenger also returns no data so
this mismatch is caught locally.