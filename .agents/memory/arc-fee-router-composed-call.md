---
name: Arc FeeRouter composed-call revert
description: Mainnet behavior of the deployed FeeRouter when it composes Arc native USDC with Circle CCTP V2.
---

Do not integrate the deployed Arc FeeRouter into user traffic until its complete bridge path has been corrected and passed a new mainnet canary. A real-wallet simulation reverted without data before broadcast, including for amounts whose protocol fee rounds to zero. The same wallet's exact allowance was valid, and isolated native-USDC `transferFrom`, `approve(nonzero)`, and `approve(0)` calls from the router address all succeeded.

**Why:** This rules out the basic allowance and individual token operations but does not prove the precise failing internal instruction. Forcing a transaction past the failed estimate would knowingly spend gas on a likely revert.

**How to apply:** Preserve pre-broadcast raw `eth_call` simulation. Diagnose the composed router-to-TokenMessenger path on an Arc-compatible fork or with trace-capable infrastructure, then redeploy rather than enabling the current address. Revoke canary allowances after any failed run.