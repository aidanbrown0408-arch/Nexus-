import { after } from "next/server";
import { getSupabaseAdmin, errorMessage } from "./supabase";

// What every AI call costs, per user and per feature.
//
// Step 1 of the billing plan (Project doc: billing-plan.md): before the
// free plan's limits are fixed, measure what people actually use and
// what it actually costs, instead of trusting estimates.
//
// Recording never fails the request it describes. A row that can't be
// written is logged and dropped — losing one measurement is better than
// losing someone's brief because a counter table was unreachable.

export type AiFeature =
  | "brief"
  | "chat"
  | "draft"
  | "prep"
  | "filter"
  | "triage"
  | "speech";

export type TokenUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

// US dollars per million tokens. Claude Sonnet 5.5 list prices, checked
// 2026-11-28: $2 input, $10 output, $2.50 cache write (5-minute), $0.10
// cache read. A model missing from this table is still recorded, with
// its tokens and a null cost, so a model change can't silently zero out
// the numbers — it shows up as "cost unknown" in the report.
const PRICES: Record<
  string,
  { input: number; output: number; cacheWrite: number; cacheRead: number }
> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
};

const n = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Dollars for one call, or null when the model's price isn't known. */
export function costOf(model: string, usage: TokenUsage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const dollars =
    (n(usage.input_tokens) * price.input +
      n(usage.output_tokens) * price.output +
      n(usage.cache_creation_input_tokens) * price.cacheWrite +
      n(usage.cache_read_input_tokens) * price.cacheRead) /
    1_000_000;
  // Stored to the millionth of a dollar; rounding here keeps tests and
  // the database agreeing on the same figure.
  return Math.round(dollars * 1_000_000) / 1_000_000;
}

export type UsageTag = {
  // Null only where no user is involved; such rows still count toward
  // the total, just unattributed.
  userId: string | null;
  feature: AiFeature;
  // Groups the several model calls one chat message can make (a tool
  // pass, then the answer), so "messages per month" counts messages,
  // not calls.
  requestId?: string;
};

let warned = false;

export async function recordUsage(
  tag: UsageTag,
  model: string,
  usage: TokenUsage | null | undefined,
  extra: { characters?: number } = {}
): Promise<void> {
  try {
    const { error } = await getSupabaseAdmin().from("ai_usage").insert({
      user_id: tag.userId,
      feature: tag.feature,
      request_id: tag.requestId ?? null,
      model,
      input_tokens: n(usage?.input_tokens),
      output_tokens: n(usage?.output_tokens),
      cache_write_tokens: n(usage?.cache_creation_input_tokens),
      cache_read_tokens: n(usage?.cache_read_input_tokens),
      characters: extra.characters ?? null,
      cost_usd: usage ? costOf(model, usage) : null,
    });
    if (error) throw error;
  } catch (err) {
    if (!warned) {
      warned = true;
      console.error(
        "[usage] could not record AI usage — has supabase/migrations/004-ai-usage.sql been applied?",
        errorMessage(err)
      );
    }
  }
}

/**
 * Record usage without making the user wait for it: the row is written
 * after the response has gone out. `after` keeps a serverless function
 * alive until it finishes; outside a request (scripts, tests) the write
 * simply runs in the background.
 */
export function trackUsage(
  tag: UsageTag,
  model: string,
  usage: TokenUsage | null | undefined,
  extra: { characters?: number } = {}
): void {
  const work = recordUsage(tag, model, usage, extra);
  try {
    after(work);
  } catch {
    // Not inside a request: nothing to extend, and `work` already runs.
  }
}
