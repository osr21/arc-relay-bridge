---
name: Deployer wallet role separation
description: Operational rule for owner, deployment, and online signer wallets.
---

The wallet historically documented as the deployer has extensive unrelated and continuing
mainnet activity. It must not be treated as a dedicated project owner, clean deployment
identity, or auditable online signer.

**Why:** A heavily reused wallet has a broad exposure history and thousands of unrelated
transactions, so repository scans cannot establish whether every use was authorized or
whether the key remained private. Provisioning it to a public application process also
collapses personal, treasury, deployment, and service risk into one credential.

**How to apply:** Standard bridge frontend/API processes must receive no private key. For
future project contracts, transfer ownership to a fresh offline or managed owner. Use a
separate low-balance, narrowly authorized hot signer only after the payout protocol has
durable authorization, limits, idempotency, and reconciliation.