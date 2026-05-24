import express from "express";
import { Bot, InlineKeyboard, session, type Context, type SessionFlavor } from "grammy";

import { config } from "./config.ts";
import { reconcilePajCashWebhook, getPajCashWebhookUrl, type PajCashWebhookPayload } from "./pajcash.ts";
import { upsertUserProfile } from "./db/users.ts";
import { escapeMarkdown } from "./utils/escape.ts";
import { runAgent, clearHistory } from "./agent.ts";

// ── Session (minimal — agent holds conversation state) ────────────────────────

type BotContext = Context & SessionFlavor<Record<string, never>>;

const bot = new Bot<BotContext>(config.BOT_TOKEN);
bot.use(session({ initial: () => ({}) }));

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtUsdc(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

function fmtNgn(n: number): string {
  return n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function mainMenu(): InlineKeyboard {
  return new InlineKeyboard()
    .text("💰 Buy USDC  (NGN → USDC)", "quick:onramp").row()
    .text("💵 Sell USDC  (USDC → NGN)", "quick:offramp").row()
    .text("💬 Chat with agent", "quick:chat");
}

// ── /start ────────────────────────────────────────────────────────────────────

bot.command("start", async (ctx) => {
  if (ctx.from) await upsertUserProfile(ctx.from.id, ctx.from.username ?? null);
  await ctx.reply(
    "Welcome to *Pajswap* 💸\n\nSwap NGN ↔ USDC instantly\\.\n\nPick an option or just *type what you want to do*:",
    { parse_mode: "MarkdownV2", reply_markup: mainMenu() }
  );
});

bot.command("reset", async (ctx) => {
  if (ctx.from) clearHistory(ctx.from.id);
  await ctx.reply("Conversation reset\\. What would you like to do?", {
    parse_mode: "MarkdownV2", reply_markup: mainMenu(),
  });
});

// ── Quick-start buttons (seed the agent with intent) ─────────────────────────

bot.callbackQuery("quick:onramp", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = ctx.from;
  if (!user) return;
  const thinking = await ctx.reply("⏳", {});
  const reply = await runAgent({ telegramId: user.id, message: "I want to buy USDC with NGN" });
  await ctx.api.editMessageText(ctx.chat!.id, thinking.message_id, escapeMarkdown(reply), {
    parse_mode: "MarkdownV2",
  }).catch(() => ctx.reply(escapeMarkdown(reply), { parse_mode: "MarkdownV2" }));
});

bot.callbackQuery("quick:offramp", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = ctx.from;
  if (!user) return;
  const thinking = await ctx.reply("⏳", {});
  const reply = await runAgent({ telegramId: user.id, message: "I want to sell USDC and receive NGN" });
  await ctx.api.editMessageText(ctx.chat!.id, thinking.message_id, escapeMarkdown(reply), {
    parse_mode: "MarkdownV2",
  }).catch(() => ctx.reply(escapeMarkdown(reply), { parse_mode: "MarkdownV2" }));
});

bot.callbackQuery("quick:chat", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply("Go ahead — ask me anything or tell me what you want to do 👇");
});

// ── All text → agent ──────────────────────────────────────────────────────────

bot.on("message:text", async (ctx) => {
  const user = ctx.from;
  if (!user) return;

  await upsertUserProfile(user.id, user.username ?? null);

  // Show typing indicator
  await ctx.replyWithChatAction("typing");

  const thinking = await ctx.reply("⏳");
  const reply = await runAgent({ telegramId: user.id, message: ctx.message.text });

  await ctx.api.editMessageText(ctx.chat.id, thinking.message_id, escapeMarkdown(reply), {
    parse_mode: "MarkdownV2",
  }).catch(() => ctx.reply(escapeMarkdown(reply), { parse_mode: "MarkdownV2" }));
});

// ── Express + webhooks ────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get("/health", (req, res) => {
  if (req.headers["x-health-token"] !== config.HEALTH_CHECK_TOKEN) {
    res.status(401).json({ error: "Unauthorized" }); return;
  }
  res.json({ ok: true });
});

app.post("/webhook/pajcash/:secret", async (req, res) => {
  if (req.params.secret !== config.PAJCASH_WEBHOOK_PATH_SECRET) { res.status(404).end(); return; }
  try {
    const payload = req.body as PajCashWebhookPayload;
    const record = await reconcilePajCashWebhook(payload);
    if (record?.telegram_id && record.status === "COMPLETED") {
      const txType = (record.transaction_type ?? "ON_RAMP").toUpperCase();
      const text = txType === "ON_RAMP"
        ? `✅ *Payment confirmed\\!*\n\n*${escapeMarkdown(fmtUsdc(record.actual_usdc_amount))} USDC* sent to your wallet\\.`
        : `✅ *NGN sent\\!*\n\n*₦${escapeMarkdown(fmtNgn(record.fiat_amount))}* sent to your bank account\\.`;
      await bot.api.sendMessage(record.telegram_id, text, { parse_mode: "MarkdownV2" }).catch(() => undefined);
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("[webhook/pajcash]", error);
    res.status(500).json({ error: "Internal error" });
  }
});

if (config.WEBHOOK_URL) {
  const webhookPath = `/bot/${config.WEBHOOK_PATH_SECRET}`;
  app.use(bot.webhook(webhookPath, { secretToken: config.WEBHOOK_SECRET }));
  console.log(`[bot] Webhook: ${config.WEBHOOK_URL}${webhookPath}`);
  console.log(`[pajcash] Webhook URL: ${getPajCashWebhookUrl()}`);
}

app.listen(config.PORT, () => console.log(`[server] Listening on port ${config.PORT}`));

if (!config.WEBHOOK_URL) {
  console.log("[bot] Polling mode");
  bot.start().catch(console.error);
}
