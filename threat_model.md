# Threat Model

## Project Overview

Arc Relay Bridge is a pnpm TypeScript workspace whose live product is a browser-based
React/Vite bridge between Arc Mainnet and Base Mainnet using Circle CCTP V2. Users connect
an injected wallet, approve an exact USDC amount, burn on the source chain, obtain a Circle
attestation through a small public Express API, and mint on the destination chain.

The standard bridge is non-custodial: the browser signs transactions and the API does not
hold user funds or sign transactions. Relay, refuel, ERC-4337 sponsorship, yield, oracle,
indexer, and project-contract services are not part of the production API and must remain
disabled until separately designed, reviewed, deployed, and operated.

## Assets

- **User USDC and native gas** — a duplicate burn, wrong recipient, wrong domain, false
  completion, or lost recovery record can delay or lose access to funds.
- **CCTP messages and attestations** — these authorize destination mints and must be
  correlated to the exact source burn, amount, domains, token, and recipient.
- **Bridge recovery state** — burn transaction hashes, message bytes, source log indexes,
  and ambiguous submission intents are required to recover interrupted transfers.
- **Deployer/owner wallet** — can control assets and any project contracts it owns. It must
  not be available to an internet-facing application process.
- **Operational API secrets** — session and third-party service credentials must not enter
  browser bundles, logs, responses, source control, or disabled service code.
- **Release configuration** — mainnet chain IDs, CCTP domains, official contract addresses,
  feature gates, and artifact routing determine where transactions and requests go.

## Trust Boundaries

- **Browser to injected wallet** — the application proposes transactions, but the wallet
  and RPC can reject, time out, return ambiguous post-broadcast errors, or report faulty
  chain state. A returned error is not proof that no transaction was broadcast.
- **Browser to source/destination RPCs** — RPC responses are untrusted availability and
  integrity inputs. A single RPC must not be sufficient evidence to discard recovery state
  after claiming a transfer is already minted.
- **Browser to Circle and API** — attestation data crosses an external-service boundary.
  Message structure and immutable fields must be validated locally before minting.
- **Browser storage and tabs** — localStorage can be tampered with, unavailable, or modified
  concurrently. Stored records must be validated and fresh burns must fail closed while any
  unresolved session or intent exists.
- **Public internet to Express API** — all callers are unauthenticated. The API may expose
  only bounded read-only metadata, health, and attestation endpoints; CORS is not
  authorization.
- **Development/deployment tools to production** — scripts may require a deployer key, but
  production web/API processes must not receive it. Testnet manifests and disabled feature
  code must not select production behavior.
- **Application to package registry/build chain** — dependency updates can introduce
  vulnerable or malicious build tooling. The lockfile and minimum release age are security
  controls.

## Scan Anchors

- Production browser: `artifacts/arc-bridge/src/main.tsx`, with fund-moving logic in
  `artifacts/arc-bridge/src/lib/bridge.ts` and recovery state in `src/lib/session.ts`.
- Production API: `artifacts/api-server/src/app.ts` and `src/routes/`; only health, network,
  chain metadata, and Circle attestation routes belong in the route tree.
- Mainnet release gate and official chain configuration: `lib/arc-relay-sdk/src/mainnet.ts`.
- Deployment/funding scripts: `scripts/src/`; treat as privileged operator tooling, never
  as API-runtime dependencies.
- Solidity contracts and disabled product modules are unreleased. Exclude them from claims
  about the standard bridge, but require a new threat model and independent review before
  enabling any of them.

## Threat Categories

### Spoofing

An attacker or faulty RPC may impersonate correct chain state, while a malicious caller may
submit another user's public CCTP message to any future relay. The browser MUST verify the
connected chain and signer before every write. CCTP message fields MUST match the expected
source/destination domains, TokenMessenger, USDC token, amount, recipient, fee limits, and
source log. A future relay MUST cryptographically bind payout recipient and accepted fee to
the source user's authenticated intent; caller-supplied recipient fields are insufficient.

### Tampering

Browser storage and API inputs are attacker-controlled. Recovery records MUST be
schema-validated, message bytes MUST match their stored hash, and invalid records MUST never
be used to mint. New burns MUST be blocked while any validated session or ambiguous intent
exists. Completing one transfer MUST remove only that burn's record. Mainnet addresses and
feature availability MUST be fixed reviewed configuration, not environment-variable
switches or client-provided values.

### Repudiation

Wallet submission can fail ambiguously after broadcast. The application MUST persist an
intent immediately before submission and a transaction-hash record immediately after the
wallet returns it. Unknown submission failures MUST retain the intent and instruct the user
to reconcile wallet activity; they MUST NOT invite an automatic retry. Any future
server-side payout MUST durably record authorization, idempotency key, signer nonce,
broadcast hash, and final receipt across restarts and concurrent instances.

### Information Disclosure

Private keys and third-party credentials MUST never appear in source, Git history, browser
bundles, logs, error responses, screenshots, or shell output. Production API source and
runtime MUST NOT reference or receive `DEPLOYER_PRIVATE_KEY`. Logger redaction is a
secondary control, not permission to provision a key. Public error responses MUST avoid
stack traces and request bodies.

### Denial of Service

Public attestation and metadata routes can be abused to consume process or upstream
capacity. Requests MUST have strict body limits, per-route rate limits, bounded polling,
timeouts, and allowlisted upstream hosts. Disabled proxy, bundler, indexer, and signing
routes MUST not be registered in the production route tree. Dependency advisories affecting
parsers or expansion algorithms MUST be patched even when currently build-only.

### Elevation of Privilege

Remote code execution in the API must not grant deployment or treasury authority.
Deployer/owner keys MUST be offline or restricted to an explicitly invoked operator
environment. Any future online signer MUST be a distinct low-balance key with narrow
on-chain permissions and spending limits. Relay, refuel, paymaster, yield, and contract
administration MUST remain disabled until server-side authorization and durable accounting
exist.

## Required Release Guarantees

- Standard bridge transactions are signed only in the user's wallet.
- Production frontend and API processes have no deployer, owner, or payout private key.
- A burn is never retried automatically after an ambiguous wallet/RPC response.
- Recovery state is retained until a successful destination mint receipt is observed or
  independently verified chain state proves completion.
- Approval is limited to the exact bridge amount; excess legacy allowance is revoked first.
- Circle message validation fails closed on every field mismatch or ambiguous candidate.
- No disabled money-moving route or signer module is reachable or bundled in production.
- Critical and high dependency advisories are zero before release.
- Enabling any deferred service requires a new security review and an explicit release-gate
  change; production environment variables alone cannot unlock it.