# Arc Mainnet gasless proof (ERC-4337 v0.7 sponsorship)

> **Result: PASS.** The deployed Arc Mainnet USDC Paymaster sponsored one real
> ERC-4337 v0.7 UserOperation submitted through a bundler, the UserOp was mined,
> the paymaster was charged USDC, and the sender paid zero gas.
>
> This is written evidence for the still-disabled gasless release flag. Nothing
> was enabled: the paymaster `gasRate` was returned to `0` at the end of the run.

## What was proven

| Claim | Evidence |
|---|---|
| A real UserOp went through the real deployed paymaster on Arc Mainnet | `eth_sendUserOperation` → `eth_getUserOperationReceipt` returned `success: true` |
| The UserOp was mined | tx [`0x44056d5c9a9dccb24d661981348255dd3b3fee4d9a5f51a422f378480891c212`](https://arcscan.app/tx/0x44056d5c9a9dccb24d661981348255dd3b3fee4d9a5f51a422f378480891c212) in block `35071602` |
| The paymaster was charged | `GasSponsored` event emitted; paymaster balance `3,000,000 → 2,849,855` (6-dec USDC units); 0.150145 USDC deducted |
| The user's gas was sponsored | account balance changed by exactly `1e12` wei (the 1-unit proof transfer only); no gas debit |

## On-chain facts

- Network: Arc Mainnet, chainId `5042`, RPC `https://rpc.mainnet.arc.io`
- Paymaster: `0x6AD3F269d041dE5572771c7050e4F3741d943323`
- EntryPoint v0.7: `0x0000000071727De22E5E9d8BAf0edAc6f37da032`
- USDC: `0x3600000000000000000000000000000000000000`
- Test account (deployed for the proof): `0xc60E7e86664De50E96AA5D93294aAA3714f7F180`
- Bundler: Pimlico, `https://api.pimlico.io/v2/5042/rpc`
- UserOp hash: `0xf5a34b8c2eb7f9cbc6bfbe9e5fb613ae0742e6ee5d986b97e9c0d111f38a6838`
- `actualGasUsed`: `203223`; `actualGasCost`: `0.00575502133125` native USDC
- test account `execute()` moved `0.000001` USDC (the proof transfer)
- After the run: `gasRate = 0`, `paused = false`, paymaster EntryPoint native deposit `0.02424497866875`

## How it was run

```sh
PIMLICO_API_KEY=... DEPLOYER_PRIVATE_KEY=... \
  pnpm --filter @workspace/scripts run prove-gasless-mainnet -- \
    --execute --ack-mainnet --ack-canary --ack-caps=0.08
```

The script (`scripts/src/proveGaslessMainnet.ts`, npm script `prove-gasless-mainnet`)
is fail-closed: without `--execute` and the three exact acknowledgements it is a
read-only dry run. It journals every transaction to
`deployments/arc-mainnet-gasless-proof.json` and only reports `PASS` when all of
these hold: a `GasSponsored` event from the paymaster addressed to the test
account, a positive USDC deduction, a decrease in the account's paymaster
balance, a decrease in the paymaster's EntryPoint deposit, and an account
balance change equal to exactly the proof transfer (so the sender, not the
paymaster, would have had to pay any gas).

## Operational note (why estimation is bypassed)

The paymaster caps a single charge at `MAX_DEDUCTION_PER_TX` (10 USDC) and
reserves that cap during `validatePaymasterUserOp` whenever the un-capped
estimate exceeds it. The bundler's `eth_estimateUserOperationGas` simulates with
internal (large) gas limits, so against a ~3 USDC account deposit it fails with
`AA33 reverted Paymaster: insufficient balance`. The proof therefore signs
explicit, bounded gas limits and submits them with `eth_sendUserOperation`, which
simulates the exact limits being signed. Estimation is attempted first and only
used when it succeeds.

This is a property of the current paymaster economics, not a defect fixed here.
Before enabling gasless for real users, confirm the deposit the paymaster
requires per UserOp against the sponsorship budget you intend to fund.
