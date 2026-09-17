import { NETWORK_ENV } from "./network";

/**
 * Bridge session persistence — saves in-progress bridge state to localStorage
 * so the user can resume after a page refresh or accidental close.
 */

export interface BridgeSession {
  burnTxHash: string;
  feeTxHash?: string;
  messageBytes?: string;
  fromChainId: number;
  toChainId: number;
  amount: string;
  recipient: string;
  savedAt: number;
  /** True when the burn's mintRecipient was the GasRelayer contract. Resume must use the relay API. */
  useGasRelay?: boolean;
}

const SESSION_KEY = `arc_bridge_session_v1_${NETWORK_ENV}`;
const LEGACY_TESTNET_SESSION_KEY = "arc_bridge_session_v1";
const MAX_AGE_MS  = 48 * 60 * 60 * 1000; // 48 hours

export function saveSession(session: BridgeSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // Storage may be unavailable (private mode, quota exceeded) — ignore
  }
}

export function loadSession(): BridgeSession | null {
  try {
    // A testnet resume is never surfaced in a mainnet-preparing build.
    const raw = localStorage.getItem(SESSION_KEY) ??
      (NETWORK_ENV === "testnet" ? localStorage.getItem(LEGACY_TESTNET_SESSION_KEY) : null);
    if (!raw) return null;
    const session = JSON.parse(raw) as BridgeSession;
    if (
      typeof session.burnTxHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(session.burnTxHash) ||
      typeof session.fromChainId !== "number" ||
      typeof session.toChainId !== "number" ||
      typeof session.savedAt !== "number" ||
      // amount must be a plain decimal string (no scientific notation, no injection)
      typeof session.amount !== "string" ||
      !/^\d+(\.\d{1,6})?$/.test(session.amount.trim()) ||
      // recipient must be a valid 0x-prefixed 20-byte Ethereum address
      typeof session.recipient !== "string" ||
      !/^0x[0-9a-fA-F]{40}$/.test(session.recipient) ||
      // messageBytes, if present, must be a 0x-prefixed hex string of even byte pairs (valid bytes)
      (session.messageBytes !== undefined && (
        typeof session.messageBytes !== "string" ||
        !/^0x([0-9a-fA-F]{2}){1,1024}$/.test(session.messageBytes)
      )) ||
      // feeTxHash, if present, must be a valid 0x-prefixed 32-byte tx hash
      (session.feeTxHash !== undefined && (
        typeof session.feeTxHash !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(session.feeTxHash)
      ))
    ) {
      clearSession();
      return null;
    }
    if (Date.now() - session.savedAt > MAX_AGE_MS) {
      clearSession();
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {}
}
