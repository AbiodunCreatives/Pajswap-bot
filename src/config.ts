import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const optionalString = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.string().optional()
);

function isRedisUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "redis:" || url.protocol === "rediss:";
  } catch {
    return false;
  }
}

const envSchema = z.object({
  BOT_TOKEN: z.string().min(1, "BOT_TOKEN is required"),
  WEBHOOK_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().optional()),
  WEBHOOK_PATH_SECRET: z.preprocess(
    (v) => (v === "" || v === undefined ? "dev-pajswap-secret" : v),
    z.string().min(12)
  ),
  WEBHOOK_SECRET: optionalString,
  HEALTH_CHECK_TOKEN: z.string().min(1, "HEALTH_CHECK_TOKEN is required"),
  PORT: z.coerce.number().int().positive().default(3000),

  PAJCASH_ENV: z.enum(["staging", "production", "local"]).default("production"),
  PAJCASH_API_KEY: optionalString,
  PAJCASH_SESSION_RECIPIENT: optionalString,
  PAJCASH_SESSION_TOKEN: optionalString,
  PAJCASH_SESSION_EXPIRES_AT: optionalString,
  PAJCASH_WEBHOOK_BASE_URL: optionalString,
  PAJCASH_WEBHOOK_PATH_SECRET: optionalString,
  // Flat USDC fee PAJCash collects per tx and remits to your business wallet
  PAJCASH_BUSINESS_USDC_FEE: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.coerce.number().nonnegative().optional()
  ),
  // NGN spread per USDC shown to user vs real rate (e.g. 20 = you keep ₦20/USDC)
  RATE_SPREAD_NGN: z.coerce.number().nonnegative().default(0),

  SUPABASE_URL: z.string().url("SUPABASE_URL must be a valid URL"),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  REDIS_MODE: z.enum(["redis", "memory"]).optional(),
  REDIS_URL: optionalString,

  GROQ_API_KEY: optionalString,
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("ERROR: Invalid environment variables:");
  for (const [field, errors] of Object.entries(parsed.error.flatten().fieldErrors)) {
    console.error(`  ${field}: ${errors?.join(", ")}`);
  }
  process.exit(1);
}

const raw = parsed.data;
export const config = {
  ...raw,
  REDIS_MODE: raw.REDIS_MODE ?? (raw.NODE_ENV === "production" ? "redis" : "memory"),
} as const;

if (config.REDIS_MODE === "redis") {
  if (!config.REDIS_URL) { console.error("ERROR: REDIS_URL required when REDIS_MODE=redis."); process.exit(1); }
  if (!isRedisUrl(config.REDIS_URL)) { console.error("ERROR: REDIS_URL must be redis:// or rediss://"); process.exit(1); }
}

export type Config = typeof config;
