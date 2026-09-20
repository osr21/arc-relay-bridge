import { ethers } from "ethers";

/**
 * Mainnet recovery state. This is deliberately append-only from the UI's
 * perspective: a new burn can never overwrite an older burn or an ambiguous
 * submission intent.
 */
export interface BridgeSession {
  burnTxHash: string;
  feeTxHash?: string;
  messageBytes?: string;
  messageHash?: string;
  sourceMessageHash?: string;
  sourceLogIndex?: number;
  fromChainId: number;
  toChainId: number;
  amount: string;
  amountUnits: string;
  recipient: string;
  savedAt: number;
  intentId?: string;
  useGasRelay?: boolean;
}

export interface BridgeIntent {
  intentId: string;
  fromChainId: number;
  toChainId: number;
  amount: string;
  amountUnits: string;
  recipient: string;
  createdAt: number;
  burnTxHash?: string;
}

interface SessionStore {
  version: 3;
  sessions: BridgeSession[];
  intents: BridgeIntent[];
}

const STORE_KEY = "arc_bridge_sessions_v3_mainnet";
const LEGACY_SESSION_KEY = "arc_bridge_session_v2_mainnet";
const CHANNEL_NAME = "arc_bridge_recovery_v1";
const TAB_LEASE_KEY = "arc_bridge_active_burn_lease_v1";
const TAB_LEASE_TTL_MS = 10 * 60 * 1000;
const listeners = new Set<() => void>();
let channel: BroadcastChannel | undefined;

function notify(): void {
  listeners.forEach((listener) => listener());
  try { channel?.postMessage({ type: "recovery-state-changed" }); } catch {}
}

function getChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === "undefined") return undefined;
  if (!channel) {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = () => listeners.forEach((listener) => listener());
  }
  return channel;
}

export function subscribeSessionStore(listener: () => void): () => void {
  listeners.add(listener);
  try {
    if (typeof window !== "undefined") window.addEventListener("storage", listener);
    getChannel();
  } catch {}
  return () => {
    listeners.delete(listener);
    try { window.removeEventListener("storage", listener); } catch {}
  };
}

function readStore(): SessionStore {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SessionStore>;
      if (parsed.version === 3 && Array.isArray(parsed.sessions) && Array.isArray(parsed.intents)) {
        return {
          version: 3,
          sessions: parsed.sessions.filter(isValidSession),
          intents: parsed.intents.filter(isValidIntent),
        };
      }
    }

    // One-time, non-destructive migration from the old singleton key.
    const legacyRaw = localStorage.getItem(LEGACY_SESSION_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as BridgeSession;
      if (isValidSession(legacy)) {
        const migrated = { version: 3 as const, sessions: [legacy], intents: [] };
        localStorage.setItem(STORE_KEY, JSON.stringify(migrated));
        return migrated;
      }
    }
  } catch {}
  return { version: 3, sessions: [], intents: [] };
}

function writeStore(store: SessionStore): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
    const persisted = localStorage.getItem(STORE_KEY);
    if (!persisted) throw new Error("Bridge recovery storage did not retain the update.");
    notify();
  } catch (error) {
    // A storage failure must stop a burn before submission. After submission,
    // throwing preserves the older intent rather than making a retry look safe.
    throw new Error("Unable to persist bridge recovery state. No new transfer is safe to submit.", {
      cause: error,
    });
  }
}

function isValidIntent(value: unknown): value is BridgeIntent {
  if (!value || typeof value !== "object") return false;
  const intent = value as BridgeIntent;
  return (
    typeof intent.intentId === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(intent.intentId) &&
    validChain(intent.fromChainId) && validChain(intent.toChainId) &&
    intent.fromChainId !== intent.toChainId &&
    validAmount(intent.amount, intent.amountUnits) &&
    validAddress(intent.recipient) &&
    typeof intent.createdAt === "number" && Number.isFinite(intent.createdAt) &&
    (intent.burnTxHash === undefined || validHash(intent.burnTxHash))
  );
}

function isValidSession(value: unknown): value is BridgeSession {
  if (!value || typeof value !== "object") return false;
  const session = value as BridgeSession;
  return (
    validHash(session.burnTxHash) &&
    validChain(session.fromChainId) && validChain(session.toChainId) &&
    session.fromChainId !== session.toChainId &&
    validAmount(session.amount, session.amountUnits) &&
    validAddress(session.recipient) &&
    typeof session.savedAt === "number" && Number.isFinite(session.savedAt) &&
    (session.feeTxHash === undefined || validHash(session.feeTxHash)) &&
    (session.messageBytes === undefined || (
      typeof session.messageBytes === "string" &&
      /^0x([0-9a-fA-F]{2}){1,1024}$/.test(session.messageBytes) &&
      typeof session.messageHash === "string" &&
      validHash(session.messageHash) &&
      !ethersHashMismatch(session.messageBytes, session.messageHash)
    )) &&
    ((session.sourceMessageHash === undefined && session.sourceLogIndex === undefined) ||
      (validHash(session.sourceMessageHash) &&
       typeof session.sourceLogIndex === "number" && session.sourceLogIndex >= 0)) &&
    (session.intentId === undefined || /^[a-zA-Z0-9_-]{8,128}$/.test(session.intentId)) &&
    (session.useGasRelay === undefined || typeof session.useGasRelay === "boolean")
  );
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}
function validChain(value: unknown): value is number {
  return value === 5042 || value === 8453;
}
function validAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}
function validAmount(amount: unknown, units: unknown): boolean {
  if (typeof amount !== "string" || typeof units !== "string" ||
      !/^\d+(\.\d{1,6})?$/.test(amount.trim()) || !/^\d+$/.test(units)) return false;
  try { return ethers.parseUnits(amount.trim(), 6).toString() === units; } catch { return false; }
}
function ethersHashMismatch(message: string, hash: string): boolean {
  try { return ethers.keccak256(message).toLowerCase() !== hash.toLowerCase(); } catch { return true; }
}

export function createIntent(
  data: Omit<BridgeIntent, "intentId" | "createdAt">,
): BridgeIntent {
  const intent: BridgeIntent = {
    ...data,
    intentId: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`,
    createdAt: Date.now(),
  };
  const store = readStore();
  store.intents = [...store.intents, intent];
  writeStore(store);
  return intent;
}

export function saveSession(session: BridgeSession): void {
  if (!isValidSession(session)) throw new Error("Refusing to persist invalid bridge recovery state.");
  const store = readStore();
  const index = store.sessions.findIndex((item) => item.burnTxHash.toLowerCase() === session.burnTxHash.toLowerCase());
  store.sessions = index < 0
    ? [...store.sessions, session]
    : store.sessions.map((item, i) => i === index ? { ...item, ...session } : item);
  writeStore(store);
}

export function attachIntent(intentId: string, burnTxHash: string): void {
  if (!validHash(burnTxHash)) throw new Error("Refusing to attach an invalid burn transaction hash.");
  const store = readStore();
  // The validated session is now the durable record. Removing only this
  // intent (never any other intent) prevents a submitted burn from remaining
  // permanently blocked while preserving all other append-only entries.
  store.intents = store.intents.filter((intent) => intent.intentId !== intentId);
  writeStore(store);
}

/** Clear only a wallet rejection that is definitive before transaction broadcast. */
export function clearRejectedIntent(intentId: string): void {
  const store = readStore();
  store.intents = store.intents.filter((intent) => intent.intentId !== intentId);
  writeStore(store);
}

/** Remove only a pre-submission intent after the user explicitly accepts risk. */
export function acknowledgeAndClearIntent(intentId: string, acknowledgement: string): void {
  if (acknowledgement !== "I understand this transfer may already have been submitted") return;
  const store = readStore();
  store.intents = store.intents.filter((intent) => intent.intentId !== intentId || intent.burnTxHash !== undefined);
  writeStore(store);
}

export function loadSessions(): BridgeSession[] {
  return readStore().sessions;
}

export function loadSession(): BridgeSession | null {
  return loadSessions()[0] ?? null;
}

export function loadIntents(): BridgeIntent[] {
  return readStore().intents;
}

export function hasUnresolvedActivity(): boolean {
  const store = readStore();
  return store.sessions.length > 0 || store.intents.length > 0;
}

/** Best-effort cross-tab lease; the append-only store remains authoritative. */
export function tryAcquireTabLease(): string | null {
  try {
    const current = localStorage.getItem(TAB_LEASE_KEY);
    if (current) {
      const parsed = JSON.parse(current) as { token?: string; expiresAt?: number };
      if (typeof parsed.expiresAt === "number" && parsed.expiresAt > Date.now()) return null;
    }
    const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(TAB_LEASE_KEY, JSON.stringify({ token, expiresAt: Date.now() + TAB_LEASE_TTL_MS }));
    notify();
    return token;
  } catch {
    // If storage is unavailable, the caller must fail closed rather than burn.
    return null;
  }
}

export function releaseTabLease(token: string): void {
  try {
    const raw = localStorage.getItem(TAB_LEASE_KEY);
    const current = raw ? JSON.parse(raw) as { token?: string } : {};
    if (current.token === token) localStorage.removeItem(TAB_LEASE_KEY);
    notify();
  } catch {}
}

/** Clear only a specifically completed burn. Calling without a hash is a no-op. */
export function clearSession(burnTxHash?: string): void {
  if (!burnTxHash || !validHash(burnTxHash)) return;
  const store = readStore();
  store.sessions = store.sessions.filter((session) => session.burnTxHash.toLowerCase() !== burnTxHash.toLowerCase());
  store.intents = store.intents.filter((intent) => intent.burnTxHash?.toLowerCase() !== burnTxHash.toLowerCase());
  writeStore(store);
}