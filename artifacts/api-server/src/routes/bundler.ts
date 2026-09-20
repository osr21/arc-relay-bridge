import { Router } from "express";

const router = Router();

const MAINNET_ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
const MAINNET_NETWORKS = new Set(["arc-mainnet", "base-mainnet"]);

// Whitelist of JSON-RPC methods the bundler proxy is allowed to forward.
// Prevents this endpoint from being used as an open proxy for arbitrary Pimlico calls.
const ALLOWED_METHODS = new Set([
  "eth_sendUserOperation",
  "eth_estimateUserOperationGas",
  "eth_getUserOperationByHash",
  "eth_getUserOperationReceipt",
  "eth_supportedEntryPoints",
]);

type JsonRpcBody = { jsonrpc?: unknown; method?: unknown; params?: unknown };

/**
 * Validate the standard ERC-4337 v0.7 wire shape. In particular, the
 * EntryPoint is the second parameter (not a property of the operation).
 * Paymaster RPC extensions are deliberately not proxied: without a local
 * quote, balance and limit check they would be an unpriced sponsorship path.
 */
export function validateBundlerRequest(body: JsonRpcBody): string | null {
  if (body.jsonrpc !== "2.0") return 'jsonrpc must be "2.0"';
  if (!Array.isArray(body.params)) return "params must be an array";
  if (typeof body.method !== "string" || !ALLOWED_METHODS.has(body.method)) {
    return `Method not allowed: ${String(body.method)}`;
  }

  if (body.method === "eth_sendUserOperation" ||
      body.method === "eth_estimateUserOperationGas") {
    const [userOperation, entryPoint] = body.params;
    if (!entryPoint || typeof entryPoint !== "string" ||
        entryPoint.toLowerCase() !== MAINNET_ENTRY_POINT.toLowerCase()) {
      return "EntryPoint v0.7 is required as the second parameter";
    }
    if (!userOperation || typeof userOperation !== "object" ||
        Array.isArray(userOperation)) {
      return "UserOperation must be an object";
    }
    const op = userOperation as Record<string, unknown>;
    for (const field of [
      "sender", "nonce", "callData", "accountGasLimits",
      "preVerificationGas", "gasFees", "paymasterAndData", "signature",
    ]) {
      if (typeof op[field] !== "string") return `Invalid v0.7 UserOperation field: ${field}`;
    }
    if (typeof op.sender !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(op.sender)) {
      return "Invalid UserOperation sender";
    }
    // Sponsorship is fail-closed until a local pricing/balance policy is
    // applied. An empty field is the non-sponsored v0.7 representation.
    if (op.paymasterAndData !== "0x") {
      return "Sponsored UserOperations are not enabled";
    }
  }
  return null;
}

router.post("/bundler/:network", async (req, res) => {
  const { network } = req.params;

  if (!MAINNET_NETWORKS.has(network) || network === "arc-mainnet") {
    res.status(400).json({ error: "Bundler network is not verified or supported" });
    return;
  }

  const body = req.body ?? {};

  // Validate minimal JSON-RPC 2.0 structure before forwarding to Pimlico.
  // Prevents malformed payloads from reaching the upstream bundler.
  if (typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "Request body must be a JSON object" });
    return;
  }
  const validationError = validateBundlerRequest(body);
  if (validationError) {
    res.status(400).json({ error: validationError });
    return;
  }

  const apiKey = process.env["PIMLICO_API_KEY"];
  if (!apiKey) {
    res.status(500).json({ error: "Bundler not configured" });
    return;
  }

  try {
    // Provider names are environment-separated; never fall back to a
    // testnet alias or silently claim Arc bundler support.
    const provider = process.env["BASE_MAINNET_BUNDLER_URL"];
    if (!provider) {
      res.status(503).json({ error: "Base mainnet bundler provider is not configured" });
      return;
    }
    const separator = provider.includes("?") ? "&" : "?";
    const url = `${provider}${separator}apikey=${apiKey}`;
    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(20_000),
    });
    const data = await upstream.json();
    res.status(upstream.status).json(data);
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    req.log.error({ err }, "Bundler proxy error");
    res.status(isTimeout ? 504 : 502).json({
      error: isTimeout ? "Bundler request timed out" : "Bundler unreachable",
    });
  }
});

export default router;
