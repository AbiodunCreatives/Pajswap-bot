import { config } from "./config.ts";
import {
  createPajCashOnrampRecord,
  createPajCashOfframpRecord,
  getPajCashOnrampByOrderId,
  upsertPajCashOnrampStatus,
  type PajCashOnramp,
} from "./db/pajcash.ts";

// ── Types ─────────────────────────────────────────────────────────────────────

interface PajCashVerifyResponse {
  recipient: string;
  isActive: string;
  expiresAt: string;
  token: string;
}

interface PajCashOnrampOrderResponse {
  id: string;
  accountNumber: string;
  accountName: string;
  amount: number;
  fiatAmount: number;
  bank: string;
  rate: number;
  recipient: string;
  currency: string;
  mint: string;
  fee?: number;
}

interface PajCashOfframpOrderResponse {
  id: string;
  address: string;
  mint: string;
  currency: string;
  amount: number;
  fiatAmount: number;
  rate: number;
  fee: number;
}

export interface PajCashBank {
  id: string;
  code: string;
  name: string;
  logo?: string;
  country: string;
}

export interface PajCashBankAccountConfirmation {
  accountName: string;
  accountNumber: string;
  bank: { id: string; name: string; code: string; country: string };
}

interface PajCashTransactionResponse {
  id: string;
  address?: string;
  signature?: string;
  mint?: string;
  currency?: string;
  amount?: number;
  usdcAmount?: number;
  fiatAmount?: number;
  sender?: string;
  recipient?: string;
  rate?: number;
  status: string;
  transactionType?: string;
  fee?: number;
}

export interface PajCashWebhookPayload {
  id: string;
  address?: string;
  signature?: string;
  mint?: string;
  currency?: string;
  amount?: number;
  usdcAmount?: number;
  fiatAmount?: number;
  sender?: string;
  recipient?: string;
  rate?: number;
  status: string;
  transactionType?: string;
}

// ── Internals ─────────────────────────────────────────────────────────────────

const PAJCASH_REQUEST_TIMEOUT_MS = 20_000;
const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function roundFiat(v: number): number { return Math.round((v + Number.EPSILON) * 100) / 100; }
function roundUsdc(v: number): number { return Math.round((v + Number.EPSILON) * 1_000_000) / 1_000_000; }

function getPajCashBaseUrl(): string {
  if (config.PAJCASH_ENV === "staging") return "https://api-staging.paj.cash";
  if (config.PAJCASH_ENV === "local") return "http://localhost:3000";
  return "https://api.paj.cash";
}

function getRequiredPajCashApiKey(): string {
  const v = config.PAJCASH_API_KEY?.trim() ?? "";
  if (!v) throw new Error("PAJCASH_API_KEY is missing.");
  return v;
}

function getRequiredPajCashSessionRecipient(): string {
  const v = config.PAJCASH_SESSION_RECIPIENT?.trim() ?? "";
  if (!v) throw new Error("PAJCASH_SESSION_RECIPIENT is missing.");
  return v;
}

function getRequiredPajCashSessionToken(): string {
  const token = config.PAJCASH_SESSION_TOKEN?.trim() ?? "";
  if (!token) throw new Error("PAJCASH_SESSION_TOKEN is missing. Run `pnpm pajcash:session`.");
  const expiresAt = config.PAJCASH_SESSION_EXPIRES_AT?.trim() ?? "";
  if (expiresAt) {
    const ms = Date.parse(expiresAt);
    if (Number.isFinite(ms) && ms <= Date.now() + 60_000) {
      throw new Error("PAJCASH session token is expired. Run `pnpm pajcash:session` again.");
    }
  }
  return token;
}

function getRequiredPajCashWebhookPathSecret(): string {
  const v = config.PAJCASH_WEBHOOK_PATH_SECRET?.trim() ?? "";
  if (!v) throw new Error("PAJCASH_WEBHOOK_PATH_SECRET is missing.");
  return v;
}

function getPajCashWebhookBaseUrl(): string {
  const explicit = config.PAJCASH_WEBHOOK_BASE_URL?.trim() ?? "";
  if (explicit) return explicit.replace(/\/+$/, "");
  throw new Error("PAJCASH_WEBHOOK_BASE_URL is missing.");
}

async function parsePajCashResponse<T>(response: Response): Promise<T> {
  const rawText = await response.text();
  let parsed: unknown = {};
  if (rawText) {
    try { parsed = JSON.parse(rawText); } catch {
      if (!response.ok) throw new Error(rawText || `PajCash request failed with ${response.status}`);
      throw new Error(`PajCash returned invalid JSON with status ${response.status}.`);
    }
  }
  if (!response.ok) {
    const message = parsed && typeof parsed === "object" && "message" in (parsed as object)
      ? String((parsed as Record<string, unknown>).message)
      : rawText || `PajCash request failed with ${response.status}`;
    throw new Error(message);
  }
  return parsed as T;
}

async function pajCashRequest<T>(
  path: string,
  input: { method?: "GET" | "POST"; token?: string; apiKey?: string; body?: Record<string, unknown> } = {}
): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (input.token) headers.Authorization = `Bearer ${input.token}`;
  if (input.apiKey) headers["x-api-key"] = input.apiKey;
  const response = await fetch(`${getPajCashBaseUrl()}${path}`, {
    method: input.method ?? "GET",
    headers,
    body: input.body ? JSON.stringify(input.body) : undefined,
    signal: AbortSignal.timeout(PAJCASH_REQUEST_TIMEOUT_MS),
  });
  return parsePajCashResponse<T>(response);
}

function normalizePajCashStatus(status: string): string {
  const n = status.trim().toUpperCase();
  if (!n) throw new Error("PajCash webhook payload is missing status.");
  return n;
}

function getPayloadUsdcAmount(payload: PajCashWebhookPayload | PajCashTransactionResponse): number | null {
  if (typeof payload.usdcAmount === "number" && Number.isFinite(payload.usdcAmount)) return roundUsdc(payload.usdcAmount);
  if (typeof payload.amount === "number" && Number.isFinite(payload.amount)) return roundUsdc(payload.amount);
  return null;
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getPajCashWebhookUrl(): string {
  return `${getPajCashWebhookBaseUrl()}/webhook/pajcash/${getRequiredPajCashWebhookPathSecret()}`;
}

export async function initiatePajCashSession(): Promise<{ email?: string; phone?: string }> {
  const recipient = getRequiredPajCashSessionRecipient();
  const apiKey = getRequiredPajCashApiKey();
  const body = recipient.includes("@") ? { email: recipient } : { phone: recipient };
  return pajCashRequest("/pub/initiate", { method: "POST", apiKey, body });
}

export async function verifyPajCashSessionOtp(otp: string): Promise<PajCashVerifyResponse> {
  const trimmedOtp = otp.trim();
  if (!trimmedOtp) throw new Error("OTP is required.");
  const recipient = getRequiredPajCashSessionRecipient();
  const apiKey = getRequiredPajCashApiKey();
  const body = recipient.includes("@")
    ? { email: recipient, otp: trimmedOtp, device: { uuid: `pajswap-${Date.now()}`, device: "Pajswap Bot", os: process.platform, browser: "Node.js" } }
    : { phone: recipient, otp: trimmedOtp, device: { uuid: `pajswap-${Date.now()}`, device: "Pajswap Bot", os: process.platform, browser: "Node.js" } };
  return pajCashRequest<PajCashVerifyResponse>("/pub/verify", { method: "POST", apiKey, body });
}

export async function getBanks(): Promise<PajCashBank[]> {
  return pajCashRequest<PajCashBank[]>("/pub/bank", { token: getRequiredPajCashSessionToken() });
}

export async function confirmBankAccount(input: { bankId: string; accountNumber: string }): Promise<PajCashBankAccountConfirmation> {
  return pajCashRequest<PajCashBankAccountConfirmation>(
    `/pub/bank-account/confirm?bankId=${encodeURIComponent(input.bankId)}&accountNumber=${encodeURIComponent(input.accountNumber)}`,
    { token: getRequiredPajCashSessionToken() }
  );
}

export async function getPajCashTransaction(orderId: string): Promise<PajCashTransactionResponse> {
  return pajCashRequest<PajCashTransactionResponse>(`/pub/transactions/${orderId}`, {
    token: getRequiredPajCashSessionToken(),
  });
}

/**
 * Non-custodial onramp: user provides their own Solana wallet address.
 * PAJCash sends USDC directly to that address — we never hold funds.
 */
export async function createOnramp(input: {
  telegramId: number;
  fiatAmount: number;
  recipientWalletAddress: string;
}): Promise<PajCashOnramp> {
  const sessionToken = getRequiredPajCashSessionToken();
  const fiatAmount = roundFiat(input.fiatAmount);
  if (!Number.isFinite(fiatAmount) || fiatAmount <= 0) throw new Error("Fiat amount must be greater than zero.");

  const body: Record<string, unknown> = {
    fiatAmount,
    currency: "NGN",
    recipient: input.recipientWalletAddress,
    mint: SOLANA_USDC_MINT,
    chain: "SOLANA",
    webhookURL: getPajCashWebhookUrl(),
  };
  if (config.PAJCASH_BUSINESS_USDC_FEE !== undefined) body.businessUSDCFee = config.PAJCASH_BUSINESS_USDC_FEE;

  const order = await pajCashRequest<PajCashOnrampOrderResponse>("/pub/onramp", { method: "POST", token: sessionToken, body });

  return createPajCashOnrampRecord({
    orderId: order.id,
    telegramId: input.telegramId,
    recipientAddress: input.recipientWalletAddress,
    mint: order.mint,
    chain: "SOLANA",
    currency: order.currency,
    bankName: order.bank,
    accountName: order.accountName,
    accountNumber: order.accountNumber,
    fiatAmount: order.fiatAmount,
    expectedUsdcAmount: order.amount,
    rate: order.rate,
    fee: order.fee ?? config.PAJCASH_BUSINESS_USDC_FEE ?? 0,
    rawPayload: order as unknown as Record<string, unknown>,
  });
}

/**
 * Non-custodial offramp: user sends USDC directly to PAJCash deposit address.
 * PAJCash sends NGN to user's bank — we never hold funds.
 */
export async function createOfframp(input: {
  telegramId: number;
  bankId: string;
  accountNumber: string;
  usdcAmount: number;
  senderWalletAddress: string;
}): Promise<{ order: PajCashOnramp; depositAddress: string }> {
  const sessionToken = getRequiredPajCashSessionToken();
  const usdcAmount = roundUsdc(input.usdcAmount);
  if (!Number.isFinite(usdcAmount) || usdcAmount <= 0) throw new Error("USDC amount must be greater than zero.");

  const body: Record<string, unknown> = {
    bank: input.bankId,
    accountNumber: input.accountNumber,
    currency: "NGN",
    amount: usdcAmount,
    mint: SOLANA_USDC_MINT,
    chain: "SOLANA",
    webhookURL: getPajCashWebhookUrl(),
  };
  if (config.PAJCASH_BUSINESS_USDC_FEE !== undefined) body.businessUSDCFee = config.PAJCASH_BUSINESS_USDC_FEE;

  const order = await pajCashRequest<PajCashOfframpOrderResponse>("/pub/offramp", { method: "POST", token: sessionToken, body });

  if (!order.address?.trim()) throw new Error("PAJCash offramp order did not return a deposit address.");

  const record = await createPajCashOfframpRecord({
    orderId: order.id,
    telegramId: input.telegramId,
    senderAddress: input.senderWalletAddress,
    depositAddress: order.address,
    mint: order.mint,
    chain: "SOLANA",
    currency: order.currency,
    bankId: input.bankId,
    accountNumber: input.accountNumber,
    usdcAmount,
    fiatAmount: order.fiatAmount,
    rate: order.rate,
    fee: order.fee ?? config.PAJCASH_BUSINESS_USDC_FEE ?? 0,
    rawPayload: order as unknown as Record<string, unknown>,
  });

  return { order: record, depositAddress: order.address };
}

/**
 * Reconcile a PAJCash webhook — verify with getTransaction and update DB.
 */
export async function reconcilePajCashWebhook(payload: PajCashWebhookPayload): Promise<PajCashOnramp | null> {
  if (!payload.id) throw new Error("PajCash webhook payload is missing id.");

  const payloadStatus = normalizePajCashStatus(payload.status);
  const transactionType = payload.transactionType?.toUpperCase() ?? "";
  if (transactionType && transactionType !== "ON_RAMP" && transactionType !== "OFF_RAMP") return null;

  const existing = await getPajCashOnrampByOrderId(payload.id);

  let record = await upsertPajCashOnrampStatus({
    orderId: payload.id,
    telegramId: existing?.telegram_id ?? null,
    recipientAddress: payload.recipient ?? existing?.recipient_address ?? null,
    sender: payload.sender ?? existing?.sender ?? null,
    mint: payload.mint ?? existing?.mint ?? null,
    chain: "SOLANA",
    currency: payload.currency ?? existing?.currency ?? "NGN",
    actualUsdcAmount: getPayloadUsdcAmount(payload),
    expectedUsdcAmount: existing?.expected_usdc_amount ?? getPayloadUsdcAmount(payload),
    fiatAmount: typeof payload.fiatAmount === "number" ? roundFiat(payload.fiatAmount) : null,
    rate: typeof payload.rate === "number" ? roundUsdc(payload.rate) : null,
    status: payloadStatus,
    transactionType: transactionType || existing?.transaction_type || "ON_RAMP",
    pajSignature: payload.signature ?? existing?.paj_signature ?? null,
    rawPayload: payload as unknown as Record<string, unknown>,
  });

  // Verify with PAJCash directly (don't trust webhook alone)
  try {
    const verified = await getPajCashTransaction(payload.id);
    record = await upsertPajCashOnrampStatus({
      orderId: payload.id,
      telegramId: record.telegram_id,
      recipientAddress: verified.recipient ?? record.recipient_address,
      sender: verified.sender ?? record.sender,
      mint: verified.mint ?? record.mint,
      chain: "SOLANA",
      currency: verified.currency ?? record.currency,
      actualUsdcAmount: getPayloadUsdcAmount(verified),
      expectedUsdcAmount: record.expected_usdc_amount > 0 ? record.expected_usdc_amount : getPayloadUsdcAmount(verified),
      fiatAmount: typeof verified.fiatAmount === "number" ? roundFiat(verified.fiatAmount) : record.fiat_amount,
      rate: typeof verified.rate === "number" ? roundUsdc(verified.rate) : record.rate,
      fee: typeof verified.fee === "number" ? roundUsdc(verified.fee) : record.fee,
      status: normalizePajCashStatus(verified.status),
      transactionType: verified.transactionType ?? record.transaction_type,
      pajSignature: verified.signature ?? record.paj_signature,
      rawPayload: verified as unknown as Record<string, unknown>,
    });
  } catch (error) {
    console.warn("[pajcash] Transaction verification failed:", error);
  }

  return record;
}
