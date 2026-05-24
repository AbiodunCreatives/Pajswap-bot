import { createGroq } from "@ai-sdk/groq";
import { generateText, tool } from "ai";
import { z } from "zod";

import { config } from "./config.ts";
import {
  getBanks,
  confirmBankAccount,
  createOnramp,
  createOfframp,
  getPajCashTransaction,
} from "./pajcash.ts";

const groq = createGroq({ apiKey: config.GROQ_API_KEY ?? "" });

// Per-user conversation history (in-memory, resets on restart)
const histories = new Map<number, { role: "user" | "assistant"; content: string }[]>();

function getHistory(telegramId: number) {
  if (!histories.has(telegramId)) histories.set(telegramId, []);
  return histories.get(telegramId)!;
}

export function clearHistory(telegramId: number): void {
  histories.delete(telegramId);
}

const SYSTEM_PROMPT = `You are Pajero, Pajswap-bot's friendly support agent. You help users swap NGN ↔ USDC instantly.

RULES:
- Ask for ONE piece of information at a time. Never list multiple questions at once.
- Be short and casual. Max 2 sentences per reply unless showing payment details.
- Never use bullet points or numbered lists when asking for info — just ask naturally.
- When you have all the info needed, call the tool immediately without asking for confirmation first.

ONRAMP flow (NGN → USDC):
1. Ask: "How much NGN do you want to send?"
2. Ask: "What's your Solana wallet address?"
3. Call create_onramp → show the bank details clearly

OFFRAMP flow (USDC → NGN):
1. Ask: "How much USDC do you want to sell?"
2. Ask: "What Solana wallet will you be sending from?"
3. Call get_banks → show top banks and ask which one
4. Ask: "What's your account number?"
5. Call confirm_bank_account → show name and ask "Is this you?"
6. Call create_offramp → show the USDC deposit address clearly

KEY FACTS:
- Onramp: user sends NGN via bank transfer → USDC goes directly to their Solana wallet
- Offramp: user sends USDC to a deposit address → NGN goes to their bank
- Usually completes in 5–15 minutes
- Small fee is built into the rate

When showing payment details after a successful order, format them clearly with line breaks.
If a user asks a question, answer it directly in one sentence.`;

export async function runAgent(input: {
  telegramId: number;
  message: string;
}): Promise<string> {
  if (!config.GROQ_API_KEY) {
    return "AI agent is not configured. Please set GROQ_API_KEY.";
  }

  const history = getHistory(input.telegramId);
  history.push({ role: "user", content: input.message });

  // Keep last 20 messages to avoid token overflow
  if (history.length > 20) history.splice(0, history.length - 20);

  try {
    const result = await Promise.race([
      generateText({
        model: groq("llama-3.3-70b-versatile"),
        system: SYSTEM_PROMPT,
        messages: history,
        maxSteps: 5,
        tools: {
        get_banks: tool({
          description: "Get list of supported Nigerian banks for offramp",
          parameters: z.object({}),
          execute: async () => {
            const banks = await getBanks();
            return banks.map((b) => ({ id: b.id, name: b.name, code: b.code }));
          },
        }),

        confirm_bank_account: tool({
          description: "Verify a bank account number and get the account holder name",
          parameters: z.object({
            bankId: z.string().describe("Bank ID from get_banks"),
            accountNumber: z.string().describe("10-digit account number"),
          }),
          execute: async ({ bankId, accountNumber }) => {
            return confirmBankAccount({ bankId, accountNumber });
          },
        }),

        create_onramp: tool({
          description: "Create an onramp order: user sends NGN via bank transfer and receives USDC to their Solana wallet",
          parameters: z.object({
            fiatAmount: z.number().positive().describe("NGN amount to send"),
            recipientWalletAddress: z.string().describe("User's Solana wallet address to receive USDC"),
            // aliases the model sometimes uses
            amount: z.number().positive().optional(),
            solana_wallet: z.string().optional(),
            wallet_address: z.string().optional(),
          }),
          execute: async (params) => {
            const fiatAmount = params.fiatAmount ?? params.amount!;
            const recipientWalletAddress = params.recipientWalletAddress ?? params.solana_wallet ?? params.wallet_address!;
            const order = await createOnramp({
              telegramId: input.telegramId,
              fiatAmount,
              recipientWalletAddress,
            });
            return {
              orderId: order.order_id,
              bankName: order.bank_name,
              accountNumber: order.account_number,
              accountName: order.account_name,
              sendAmount: `₦${fiatAmount.toLocaleString("en-NG")}`,
              receiveAmount: `${order.expected_usdc_amount} USDC`,
              rate: `₦${(order.rate - config.RATE_SPREAD_NGN).toLocaleString("en-NG")}/USDC`,
              expiresIn: "30 minutes",
            };
          },
        }),

        create_offramp: tool({
          description: "Create an offramp order: user sends USDC to a deposit address and receives NGN to their bank",
          parameters: z.object({
            usdcAmount: z.number().positive().describe("USDC amount to sell"),
            senderWalletAddress: z.string().describe("User's Solana wallet address they will send from"),
            bankId: z.string().describe("Bank ID from get_banks"),
            accountNumber: z.string().describe("10-digit bank account number"),
            // aliases
            amount: z.number().positive().optional(),
            solana_wallet: z.string().optional(),
            wallet_address: z.string().optional(),
            bank_id: z.string().optional(),
            account_number: z.string().optional(),
          }),
          execute: async (params) => {
            const usdcAmount = params.usdcAmount ?? params.amount!;
            const senderWalletAddress = params.senderWalletAddress ?? params.solana_wallet ?? params.wallet_address!;
            const bankId = params.bankId ?? params.bank_id!;
            const accountNumber = params.accountNumber ?? params.account_number!;
            const { order, depositAddress } = await createOfframp({
              telegramId: input.telegramId,
              bankId,
              accountNumber,
              usdcAmount,
              senderWalletAddress,
            });
            return {
              orderId: order.order_id,
              depositAddress,
              sendAmount: `${usdcAmount} USDC`,
              receiveAmount: `₦${order.fiat_amount.toLocaleString("en-NG")}`,
              rate: `₦${order.rate.toLocaleString("en-NG")}/USDC`,
              bankName: order.bank_name,
              accountNumber: order.account_number,
            };
          },
        }),

        get_transaction_status: tool({
          description: "Check the status of a PAJCash transaction by order ID",
          parameters: z.object({
            orderId: z.string().describe("PAJCash order ID"),
          }),
          execute: async ({ orderId }) => {
            const tx = await getPajCashTransaction(orderId);
            return { status: tx.status, transactionType: tx.transactionType, amount: tx.amount, fiatAmount: tx.fiatAmount };
          },
        }),
      },
    }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Request timed out. Please try again.")), 30_000)
      ),
    ]);

    const reply = result.text;
    history.push({ role: "assistant", content: reply });
    return reply;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    console.error("[agent] Error:", msg);
    return `Sorry, I ran into an issue: ${msg}. Please try again or use the menu buttons.`;
  }
}
