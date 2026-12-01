// What Nexus's AI features cost, per user, for one month.
//
//   npm run usage              this month
//   npm run usage -- 2026-11   a given month
//
// Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from
// .env.local. Needs supabase/migrations/004-ai-usage.sql applied. Read-only.
//
// This is step 1 of the billing plan: the numbers here replace the
// estimates in billing-plan.md and decide whether the free plan's
// 30 messages and 3 actions a month are the right limits.
import fs from "node:fs";
import { createClient } from "@supabase/supabase-js";

const FREE_MESSAGES = 30;
const FREE_ACTIONS = 3;

const env = Object.fromEntries(
  fs
    .readFileSync(".env.local", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "")])
);
if (!env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Need NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.");
  process.exit(1);
}
const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const arg = process.argv[2];
const now = new Date();
const [year, month] = arg && /^\d{4}-\d{2}$/.test(arg)
  ? arg.split("-").map(Number)
  : [now.getUTCFullYear(), now.getUTCMonth() + 1];
const start = new Date(Date.UTC(year, month - 1, 1));
const end = new Date(Date.UTC(year, month, 1));
const label = start.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function fail(error) {
  if (error?.code === "42P01" || error?.code === "PGRST205") {
    console.error("The usage table isn't there yet. Run supabase/migrations/004-ai-usage.sql in the Supabase SQL editor first.");
  } else {
    console.error("Supabase error:", error?.message ?? error);
  }
  process.exit(1);
}

// Per-user totals.
const { data: rows, error } = await supabase
  .from("usage_monthly")
  .select("*")
  .eq("month", start.toISOString());
if (error) fail(error);

// Per-call averages, to replace the plan's estimates.
const calls = [];
for (let from = 0; ; from += 1000) {
  const { data, error: e } = await supabase
    .from("ai_usage")
    .select("feature, request_id, cost_usd")
    .gte("created_at", start.toISOString())
    .lt("created_at", end.toISOString())
    .range(from, from + 999);
  if (e) fail(e);
  calls.push(...data);
  if (data.length < 1000) break;
}

const money = (v) => `$${Number(v).toFixed(2)}`;
const cents = (v) => `$${Number(v).toFixed(3)}`;
const short = (id) => (id ? (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id) : "(no user)");

console.log(`\nNexus usage — ${label}\n`);

if (!rows.length && !calls.length) {
  console.log("Nothing recorded yet this month. Use Nexus for a while and run this again.\n");
  process.exit(0);
}

const users = rows.filter((r) => r.user_id).sort((a, b) => b.ai_cost_usd - a.ai_cost_usd);
const header = ["User", "Briefs", "Messages", "Actions", "Drafts", "Prep", "Filters/triage", "Speech chars", "AI cost"];
const table = users.map((r) => [
  short(r.user_id), r.briefs, r.messages, r.free_actions, r.drafts, r.preps, r.filter_triage, r.speech_chars, money(r.ai_cost_usd),
]);
const widths = header.map((h, i) => Math.max(h.length, ...table.map((row) => String(row[i]).length)));
const line = (cells) => cells.map((c, i) => (i === 0 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i]))).join("  ");
console.log(line(header));
console.log(widths.map((w) => "-".repeat(w)).join("  "));
for (const row of table) console.log(line(row));

const total = rows.reduce((s, r) => s + Number(r.ai_cost_usd), 0);
const costs = users.map((r) => Number(r.ai_cost_usd));
console.log(`\n${users.length} user${users.length === 1 ? "" : "s"} · total ${money(total)}` +
  (users.length ? ` · average ${money(total / users.length)} · highest ${money(Math.max(...costs))}` : ""));

// What each thing costs, on average.
const sums = {};
const chatByMessage = new Map();
for (const c of calls) {
  if (c.cost_usd == null) continue;
  if (c.feature === "chat") {
    chatByMessage.set(c.request_id, (chatByMessage.get(c.request_id) ?? 0) + Number(c.cost_usd));
  } else {
    sums[c.feature] ??= { n: 0, cost: 0 };
    sums[c.feature].n += 1;
    sums[c.feature].cost += Number(c.cost_usd);
  }
}
if (chatByMessage.size) {
  const total = [...chatByMessage.values()].reduce((s, v) => s + v, 0);
  sums.chat = { n: chatByMessage.size, cost: total };
}
const names = { brief: "Brief", chat: "Chat message", draft: "Draft reply", prep: "Meeting prep", filter: "Filter", triage: "Triage" };
const featureLines = Object.entries(sums).filter(([, v]) => v.n);
if (featureLines.length) {
  console.log("\nAverage cost of each:");
  for (const [f, v] of featureLines) {
    console.log(`  ${(names[f] ?? f).padEnd(14)} ${cents(v.cost / v.n)}   (${v.n} recorded)`);
  }
}

// The free plan check.
if (users.length) {
  const overMessages = users.filter((r) => r.messages > FREE_MESSAGES).length;
  const overActions = users.filter((r) => r.free_actions > FREE_ACTIONS).length;
  console.log(`\nFree-plan check (${FREE_MESSAGES} messages, ${FREE_ACTIONS} actions a month):`);
  console.log(`  ${overMessages} of ${users.length} went over ${FREE_MESSAGES} messages`);
  console.log(`  ${overActions} of ${users.length} went over ${FREE_ACTIONS} actions`);
}

const unpriced = rows.reduce((s, r) => s + Number(r.unpriced_calls), 0);
if (unpriced) {
  console.log(`\nNote: ${unpriced} call(s) used a model with no price in lib/usage.ts, so they're not in the totals.`);
}
console.log("\nSpeech (voice) isn't in the AI cost: it's billed by length — see the characters column.\n");
