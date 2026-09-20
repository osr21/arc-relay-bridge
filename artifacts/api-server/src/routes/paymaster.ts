import { Router } from "express";
import { ethers } from "ethers";

const router = Router();

// Sponsorship is priced in USDC atomic units. Keep the policy explicit and
// deterministic so a stale oracle or malformed UserOperation cannot create an
// unbounded liability.
export const PAYMASTER_POLICY = {
  maxGasLimit: 2_000_000n,
  maxFeePerGasWei: 100_000_000_000n, // 100 gwei
  maxChargeUsdc: 250_000n, // $0.25 per UserOperation
  minBalanceBufferUsdc: 50_000n,
} as const;

export function validatePaymasterCost(input: {
  verificationGasLimit: bigint;
  callGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  chargeUsdc: bigint;
  balanceUsdc: bigint;
}): { ok: true } | { ok: false; reason: string } {
  const totalGas = input.verificationGasLimit + input.callGasLimit + input.preVerificationGas;
  if (totalGas <= 0n || totalGas > PAYMASTER_POLICY.maxGasLimit) {
    return { ok: false, reason: "UserOperation gas limit exceeds sponsorship policy" };
  }
  if (input.maxFeePerGas <= 0n || input.maxFeePerGas > PAYMASTER_POLICY.maxFeePerGasWei) {
    return { ok: false, reason: "UserOperation gas price exceeds sponsorship policy" };
  }
  if (input.chargeUsdc <= 0n || input.chargeUsdc > PAYMASTER_POLICY.maxChargeUsdc) {
    return { ok: false, reason: "Paymaster charge exceeds per-operation limit" };
  }
  if (input.balanceUsdc < input.chargeUsdc + PAYMASTER_POLICY.minBalanceBufferUsdc) {
    return { ok: false, reason: "Insufficient paymaster balance for sponsorship" };
  }
  return { ok: true };
}

const PAYMASTER_ABI = [
  "function balances(address user) view returns (uint256)",
  "function gasRate() view returns (uint256)",
  "function paused() view returns (bool)",
  "function MAX_DEDUCTION_PER_TX() view returns (uint256)",
];

interface ChainInfo {
  name: string;
  chainId: number;
  rpcUrl: string;
  paymasterAddress: string;
  usdc: string;
  explorerUrl: string;
  entryPoint?: string;
}

// Paymaster addresses: v6-hardened (deployed 2026-06-16)
const CHAINS: ChainInfo[] = [
  // Mainnet entries intentionally have no paymaster address until a reviewed
  // deployment manifest is approved. They must not inherit testnet aliases.
  {
    name: "Arc Mainnet",
    chainId: 5042,
    rpcUrl: "https://rpc.mainnet.arc.io",
    paymasterAddress: "",
    usdc: "0x3600000000000000000000000000000000000000",
    explorerUrl: "https://explorer.arc.io",
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  },
  {
    name: "Base Mainnet",
    chainId: 8453,
    rpcUrl: "https://mainnet.base.org",
    paymasterAddress: "",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    explorerUrl: "https://basescan.org",
    entryPoint: "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  },
  {
    name: "Arc Testnet",
    chainId: 5042002,
    rpcUrl: "https://rpc.drpc.testnet.arc.network",
    paymasterAddress: "0xEE39e1690F1bE07e8a68813f57cE3142197CECf6",
    usdc: "0x3600000000000000000000000000000000000000",
    explorerUrl: "https://testnet.arcscan.app",
  },
  {
    name: "Ethereum Sepolia",
    chainId: 11155111,
    rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
    paymasterAddress: "0xe7ED22eF9Af9CAd98B048979dbd726e89dd0D417",
    usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    explorerUrl: "https://sepolia.etherscan.io",
  },
  {
    name: "Base Sepolia",
    chainId: 84532,
    rpcUrl: "https://sepolia.base.org",
    paymasterAddress: "0x5f309aE9A9A364Ae18af77b7733bB9C43A032A4A",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    explorerUrl: "https://sepolia.basescan.org",
  },
  {
    name: "Avalanche Fuji",
    chainId: 43113,
    rpcUrl: "https://api.avax-test.network/ext/bc/C/rpc",
    paymasterAddress: "0x0D3B7bd972F4Cc3CDAB62E1cFafcA79F8d7167f5",
    usdc: "0x5425890298aed601595a70AB815c96711a31Bc65",
    explorerUrl: "https://testnet.snowtrace.io",
  },
];

/**
 * GET /api/paymaster/chains
 * Returns all chains with paymaster config.
 */
router.get("/paymaster/chains", (_req, res) => {
  res.json({
    chains: CHAINS.map((c) => ({
      chainId: c.chainId,
      name: c.name,
      paymasterAddress: c.paymasterAddress || null,
      usdc: c.usdc,
      explorerUrl: c.explorerUrl,
      deployed: !!c.paymasterAddress,
    })),
  });
});

/**
 * GET /api/paymaster/balance/:address
 * Returns the user's USDC gas balance across all deployed paymaster chains.
 */
router.get("/paymaster/balance/:address", async (req, res) => {
  const { address } = req.params;

  if (!ethers.isAddress(address)) {
    res.status(400).json({ error: "Invalid address" });
    return;
  }

  const deployed = CHAINS.filter((c) => !!c.paymasterAddress);

  if (deployed.length === 0) {
    res.json({
      address,
      balances: [],
      totalUsdcRaw: "0",
      totalUsdc: "0.000000",
      note: "No paymaster contracts deployed yet. Run deploy-paymaster script.",
    });
    return;
  }

  const results = await Promise.allSettled(
    deployed.map(async (chain) => {
      const provider = new ethers.JsonRpcProvider(chain.rpcUrl);
      const contract = new ethers.Contract(chain.paymasterAddress, PAYMASTER_ABI, provider);
      const [balance, gasRate, paused] = await Promise.all([
        contract.balances(address) as Promise<bigint>,
        contract.gasRate()         as Promise<bigint>,
        contract.paused()          as Promise<boolean>,
      ]);
      return {
        chainId: chain.chainId,
        name: chain.name,
        paymasterAddress: chain.paymasterAddress,
        balance: balance.toString(),
        balanceUsdc: (Number(balance) / 1e6).toFixed(6),
        gasRate: gasRate.toString(),
        paused,
        explorerUrl: chain.explorerUrl,
      };
    })
  );

  const balances = results.map((r, i) =>
    r.status === "fulfilled"
      ? r.value
      : {
          chainId: deployed[i].chainId,
          name: deployed[i].name,
          paymasterAddress: deployed[i].paymasterAddress,
          balance: null,
          balanceUsdc: null,
          gasRate: null,
          paused: null,
          error: (r.reason as Error)?.message ?? "RPC error",
          explorerUrl: deployed[i].explorerUrl,
        }
  );

  const total = balances.reduce((sum, b) => {
    if (b.balance) return sum + BigInt(b.balance);
    return sum;
  }, 0n);

  res.json({
    address,
    balances,
    totalUsdcRaw: total.toString(),
    totalUsdc: (Number(total) / 1e6).toFixed(6),
  });
});

export default router;
