# Deferred-service mainnet preflight (read-only)

> The standard Arc Mainnet ↔ Base Mainnet CCTP V2 bridge is live and validated.
> This older diagnostic remains for evaluating the separately disabled relay,
> gasless, refuel, and contract-deployment work. It is not the readiness signal
> for the standard bridge. See [Mainnet validation](mainnet-validation.md).

Run the preflight from the repository root with an explicit public address:

```sh
pnpm --filter @workspace/scripts run mainnet-preflight -- \
  --deployer 0xdb5019b8DfbccEF8906C39B16a4870082eAbBc4C \
  --output docs/mainnet-preflight.json
```

The command does not read environment variables, secrets, private keys, or
deployment files. It does not construct a signer or send a transaction. It
checks the actual chain ID before using the pinned Arc Mainnet and Base Mainnet
addresses for CCTP V2, reads CCTP/USDC metadata and balances, checks contract code, and
performs bounded `eth_estimateGas` calls.

The Arc USDC system/precompile address is the one intentional no-bytecode
exception for the code check; TokenMessenger, MessageTransmitter,
EntryPoint v0.7, and Base USDC must expose code.

Each contract is compiled from the current Solidity source independently with
solc 0.8.20, optimizer 200 runs, and `evmVersion: paris`; checked-in or
generated deployment artifacts are not trusted. Estimate constructor values
are explicitly indicative placeholders: the supplied deployer is used as
`feeRecipient` and relayer, with relay fee `1 USDC`, gas rate `2`, fee `30`
basis points. Only GasRelayerV2, Paymaster and FeeRouter are estimated;
YieldVault is excluded because mainnet yield is disabled. An estimate failure is reported as a
failure; no gas number is inferred.

The historical report contains `launchReady: false` for the broader product
that included deferred services. It is a diagnostic snapshot, not an audit or
a deployment approval. Gas cost is shown as
`gasEstimate × gasPrice` for execution only. In particular, Base estimates
exclude L1/security/staking/liquidity costs. A successful estimate does not
establish contract safety.

Known blockers are retained in every report: GasRelayerV2 needs authenticated
source-burn integration and verified deployment (legacy GasRelayer is unsafe),
simulated YieldVault yields can consume other principal,
backend payout idempotency is not durable, and the mainnet AA provider and
contracts are unconfigured. Testnet application configuration is not changed
by this command.

## Release scope and outstanding decisions

The standard Arc Mainnet ↔ Base Mainnet bridge has since been activated and
validated with a real round trip. Relay, gasless transactions, refuel, and
yield remain disabled. No transactions are signed by this preflight.

Before enabling any deferred service:

1. Complete integration and review of the new relay payout recipient and accepted fee binding to authenticated transfer
   intent. A caller-supplied `recipient` is not authenticated simply because
   Circle attests to the accompanying CCTP message. Add adversarial tests
   for competing callers, modified recipients and direct minting.
2. Keep the simulated yield product disabled. The current
   vault caps withdrawal at its entire balance, not surplus above all user
   principal. For example, with two 100-USDC deposits and no reward funding,
   a 110-USDC first withdrawal leaves only 90 for the second depositor.
   Do not present configured APYs as investment returns. The real strategy
   or explicitly treasury-funded reward model needs a product decision.
3. Make relay/refuel payment processing durable and idempotent, with receipt
   reconciliation and recovery across restarts and concurrent requests.
4. Verify bundler support and the exact account/EntryPoint combination for
   each mainnet; code existing at an EntryPoint address is not a working AA
   integration. Pimlico's supported-chains page checked on 2026-09-17 lists
   Base Mainnet and Arc Testnet; Arc Mainnet support remains unconfirmed.
5. Keep testnet routes, sandbox Iris requests, and historical deployment
   manifests isolated from the mainnet runtime. Keep incomplete features
   inaccessible on mainnet.
6. Agree on owner/fee treasury, operational liquidity, sponsorship limits and
   deployment budget. Obtain independent contract/integration review, test
   recovery paths, and complete a small, explicitly authorized mainnet canary
   before enabling public use.

The constructor estimates in the JSON are for **current, unreleased source**
and placeholder constructor policies, not approval to deploy those contracts.
Repaired contracts must be recompiled and re-estimated. Setup calls, native
gas reserves, EntryPoint deposits/stakes, refuel liquidity, reward funding,
and Base L1 data fees are not included in the quoted execution costs.

### Official references

- [Arc network settings](https://docs.arc.io/arc/references/connect-to-arc)
- [Base network settings](https://docs.base.org/get-started/connect-to-base)
- [Circle CCTP addresses](https://developers.circle.com/cctp/references/contract-addresses)
- [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)
- [Pimlico supported chains](https://docs.pimlico.io/guides/supported-chains)


## 2026-09-17 deployment and canary result

Six contracts were deployed under the approved cumulative caps. All deployment
receipts succeeded, but no mainnet capability was enabled.

The first Arc-to-Base canary stopped before the burn was signed. The Arc USDC
approval of `0.10 USDC` to the deployed Arc relay succeeded in transaction
`0xec6434ac25cef9336c606aa21197c7eae92f3abff10c4ad2ec76eb750d44ac65`.
The subsequent burn estimate reverted, so no USDC was burned and no Circle
message was created.

Read-only state-override diagnosis showed that Circle's Arc
`TokenMessengerV2.depositForBurnWithHook` completed its internal work and
returned empty data, matching Circle's current source ABI. The deployed relay
incorrectly declared a `uint64` return and reverted while Solidity decoded the
empty successful return. The source interface has been corrected to declare no
return value, and the 16-group adversarial relay suite passes with the corrected
ABI.

The corrected relays require a new paired deployment because each relay binds
the other relay address immutably. The read-only 110% gas reservations at the
current nonces are:

- Arc: relay `0xC390aCA2c3E0d350CAC94C6b8eBC2C1d8885b34f`,
  maximum `0.050616025308` native USDC gas.
- Base: relay `0x5c7c462ebF5D7aC66e418D992657b62A81d7D9c9`,
  maximum `0.000015186558` ETH gas.

These reservations exceed the remaining Arc authorization. Do not deploy the
corrected pair or resume either canary until a new exact cumulative budget is
approved and a separate repair plan has passed independent review.


## Authorized deployment and canary operator

`mainnet-launch` is fail-closed and defaults to a read-only dry run. It
compiles current `GasRelayerV2.sol`, `Paymaster.sol`, and `FeeRouter.sol`
source with solc 0.8.20 (optimizer 200, Paris), never using checked-in
bytecode:

```sh
pnpm --filter @workspace/scripts run mainnet-launch
pnpm --filter @workspace/scripts run mainnet-launch -- canary --direction arc-to-base
```

Deployment requires all three exact acknowledgements and an operator key only
in the execution environment (the key is not read in dry-run mode):

```sh
MAINNET_DEPLOYER_KEY=... pnpm --filter @workspace/scripts run mainnet-launch -- \
  --execute --ack-mainnet --ack-no-funding --ack-gas-caps
```

The command is restricted to Arc 5042 and Base 8453, pins CCTP V2, USDC, and
EntryPoint addresses, binds predicted counterpart relays before deployment,
and writes only `docs/mainnet-deployment-manifest.json`. It never funds a
Paymaster, refuels, enables capabilities, publishes, or touches a testnet
manifest. A live canary requires the same acknowledgements and resumes from
the atomic `docs/mainnet-canary-state.json` state file; an existing burn
receipt is never reburned.


## 2026-12-07 gasless sponsorship proof (informational)

One real ERC-4337 v0.7 UserOperation was submitted through the deployed Arc
Mainnet USDC Paymaster via Pimlico and confirmed on chain: the UserOp was mined
(`0x44056d5c9a9dccb24d661981348255dd3b3fee4d9a5f51a422f378480891c212`), the
paymaster was charged 0.150145 USDC, and the sender paid zero gas. Gasless
remains disabled: the paymaster `gasRate` was returned to `0` after the run and
the release flag was not changed.

Full evidence is in [gasless-mainnet-proof.md](gasless-mainnet-proof.md). It is
recorded so the gasless feature can be enabled with evidence rather than
assumption, but it is not itself an approval to enable it: sponsorship funding,
the per-UserOp deposit the paymaster requires, and independent review still
need to be agreed.
