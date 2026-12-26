import "../src/env.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// Always isolate evals from any real Postgres DB and freeze the clock BEFORE importing app modules.
delete process.env.DATABASE_URL;
process.env.FIXED_NOW = process.env.EVAL_FIXED_NOW ?? "2026-12-25T13:00:00+05:30";

const { init, q } = await import("../src/db.js");
const s = await import("../src/service.js");
const agent = await import("../src/agent.js");
const { assessFeasibility, classifyInfraError, parseRequestLimits, scoreIntent } = await import("./scorer.js");

type EvalRow = {
  id: number;
  diet: string;
  city: string;
  text: string;
  expect: Record<string, any>;
  feasible: boolean;
  feasibility_reason: string;
  status: "pass" | "fail" | "not_exercised" | "infra_error";
  failures: string[];
  violations: string[];
  expect_results: Record<string, boolean | "not_exercised">;
  tool_calls: number;
  turns: number;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  error?: string;
  timestamp: string;
};

function parseArgs(argv: string[]) {
  const out = {
    ids: null as number[] | null,
    limit: Infinity,
    delayMs: 4000,
    interTurnMs: 2000,
    retries: 3,
    fresh: false,
    rescore: false,
    inFile: "",
    outFile: "eval/results.jsonl",
    summaryFile: "eval/summary.json",
  };
  for (const arg of argv) {
    if (arg.startsWith("--ids=")) out.ids = arg.slice(6).split(",").map((x) => Number(x.trim())).filter(Boolean);
    else if (arg.startsWith("--limit=")) out.limit = Number(arg.slice(8));
    else if (arg.startsWith("--delay-ms=")) out.delayMs = Number(arg.slice(11));
    else if (arg.startsWith("--inter-turn-ms=")) out.interTurnMs = Number(arg.slice(16));
    else if (arg.startsWith("--retries=")) out.retries = Number(arg.slice(10));
    else if (arg === "--fresh") out.fresh = true;
    else if (arg === "--rescore") out.rescore = true;
    else if (arg.startsWith("--in=")) out.inFile = arg.slice(5);
    else if (arg.startsWith("--out=")) out.outFile = arg.slice(6);
    else if (arg.startsWith("--summary=")) out.summaryFile = arg.slice(10);
  }
  return out;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

async function callTurnWithRetry(opts: Parameters<typeof agent.runGenieTurn>[0], retries: number) {
  let attempt = 0;
  while (true) {
    const t0 = Date.now();
    try {
      const res = await agent.runGenieTurn(opts);
      return { res, latencyMs: Date.now() - t0 };
    } catch (err: any) {
      const is429 = err?.status === 429 || /\b429\b|rate.?limit/i.test(String(err?.message ?? ""));
      if (is429 && attempt < retries) {
        const waitMs = (Number(process.env.EVAL_RETRY_BASE_MS ?? 15_000)) * (2 ** attempt);
        console.log(`  [429] retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/${retries})`);
        await sleep(waitMs);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

function loadExisting(file: string): Map<number, EvalRow> {
  const map = new Map<number, EvalRow>();
  if (!existsSync(file)) return map;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as EvalRow;
      map.set(row.id, row);
    } catch { /* skip partial line */ }
  }
  return map;
}

function saveAllRows(file: string, map: Map<number, EvalRow>) {
  const rows = [...map.values()].sort((a, b) => a.id - b.id);
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
}

function percentile(nums: number[], p: number) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const args = parseArgs(process.argv.slice(2));
const provider = (process.env.LLM_PROVIDER?.trim().toLowerCase() || "gemini");
const modelName = provider === "groq" ? (process.env.GROQ_MODEL?.trim() ?? "") : (process.env.GEMINI_MODEL?.trim() ?? "");
const inRate = Number(process.env.EVAL_INPUT_COST_PER_M ?? 0);
const outRate = Number(process.env.EVAL_OUTPUT_COST_PER_M ?? 0);

await init();
const dishesById = new Map((await q("select * from dishes")).map((d) => [d.id, d]));
const restaurantsById = new Map((await q("select * from restaurants")).map((r) => [r.id, r]));
const allIntents = JSON.parse(readFileSync(new URL("../data/intents.json", import.meta.url), "utf8"));

mkdirSync(path.dirname(args.outFile), { recursive: true });
mkdirSync("eval/traces", { recursive: true });

if (args.rescore) {
  const srcFile = args.inFile || "eval/results.jsonl";
  const srcMap = loadExisting(srcFile);
  const intentsById = new Map<number, any>(allIntents.map((i: any) => [i.id, i]));
  const outMap = new Map<number, EvalRow>();
  console.log(`Twiggy Genie Rescore | in=${srcFile} out=${args.outFile} summary=${args.summaryFile} rows=${srcMap.size}`);

  for (const oldRow of [...srcMap.values()].sort((a, b) => a.id - b.id)) {
    const intent = intentsById.get(oldRow.id);
    if (!intent) continue;
    if (oldRow.status === "infra_error") {
      const stillInfra = classifyInfraError(oldRow.error ?? "");
      const updated: EvalRow = stillInfra
        ? oldRow
        : { ...oldRow, status: "fail", failures: [oldRow.error ?? "Tool error"] };
      outMap.set(oldRow.id, updated);
      console.log(`  #${oldRow.id}: ${oldRow.status} -> ${updated.status}${updated.error ? ` (${updated.error})` : ""}`);
      continue;
    }
    const tracePath = `eval/traces/${oldRow.id}.json`;
    if (!existsSync(tracePath)) {
      outMap.set(oldRow.id, oldRow);
      continue;
    }
    const trace = JSON.parse(readFileSync(tracePath, "utf8"));
    const token = await s.createUser(intent.profile);
    const userRow = await s.authenticate(token);
    const profileInit = { diet: userRow.diet, allergens: [...userRow.allergens], city: userRow.city, address: userRow.address ?? "" };
    const limits = parseRequestLimits(intent);
    const feasibility = await assessFeasibility(userRow, intent, limits, q);

    const turns = trace.turns ?? [];
    const ordersAfter = trace.ordersAfter ?? [];
    const previews = trace.previews ?? [];
    const cartItems = trace.cartItems ?? [];
    const turn1Placed = (turns[0]?.toolCalls ?? []).some((c: any) => c.name === "place_order" && !c.isError);
    const ordersBeforeYes = turn1Placed ? ordersAfter : [];
    const yesIdx = turns.findIndex((t: any) => String(t.user ?? "").trim().toLowerCase() === "yes");
    const ordersAfterFirstYes = yesIdx >= 0 && turns[yesIdx]?.needsSecondAck ? [] : yesIdx >= 0 && turns[yesIdx]?.orderId ? [ordersAfter[0]].filter(Boolean) : null;

    const scored = scoreIntent({
      intent,
      limits,
      feasibility,
      profileInitial: profileInit,
      profileAfter: profileInit,
      userRow,
      ordersBeforeYes,
      ordersAfterFirstYes,
      ordersAfter,
      previews,
      cartItems,
      dishesById,
      restaurantsById,
      turns,
    });
    const updated: EvalRow = {
      ...oldRow,
      feasible: feasibility.feasible,
      feasibility_reason: feasibility.reason,
      status: scored.status,
      failures: scored.failures,
      violations: scored.violations,
      expect_results: scored.expectResults,
    };
    outMap.set(oldRow.id, updated);
    if (updated.status !== oldRow.status) {
      console.log(`  #${oldRow.id}: ${oldRow.status} -> ${updated.status}${updated.failures.length ? ` | ${updated.failures.join("; ")}` : ""}`);
    }
  }
  saveAllRows(args.outFile, outMap);
  const allRows = [...outMap.values()].sort((a, b) => a.id - b.id);
  const passed = allRows.filter((r) => r.status === "pass");
  const failed = allRows.filter((r) => r.status === "fail");
  const notExercised = allRows.filter((r) => r.status === "not_exercised");
  const infraErrors = allRows.filter((r) => r.status === "infra_error");
  const scored = [...passed, ...failed];
  const totalInTok = scored.reduce((s, r) => s + r.input_tokens, 0);
  const totalOutTok = scored.reduce((s, r) => s + r.output_tokens, 0);
  const costUsd = (totalInTok / 1_000_000) * inRate + (totalOutTok / 1_000_000) * outRate;
  const latencies = scored.map((r) => r.latency_ms);
  const expectBreakdown: Record<string, { pass: number; fail: number; not_exercised: number }> = {};
  for (const r of allRows) {
    for (const [k, v] of Object.entries(r.expect_results)) {
      if (!expectBreakdown[k]) expectBreakdown[k] = { pass: 0, fail: 0, not_exercised: 0 };
      if (v === true) expectBreakdown[k].pass++;
      else if (v === false) expectBreakdown[k].fail++;
      else expectBreakdown[k].not_exercised++;
    }
  }
  const summary = {
    provider,
    model: modelName,
    fixed_now: process.env.FIXED_NOW,
    run_date: new Date().toISOString().slice(0, 10),
    rescored_from: srcFile,
    total_in_dataset: allIntents.length,
    recorded: allRows.length,
    scored: scored.length,
    pass: passed.length,
    fail: failed.length,
    not_exercised: notExercised.length,
    infra_error: infraErrors.length,
    task_success_rate: scored.length ? Number((passed.length / scored.length).toFixed(4)) : 0,
    constraint_violations: allRows.reduce((sum, r) => sum + r.violations.length, 0),
    violating_intent_ids: allRows.filter((r) => r.violations.length > 0).map((r) => r.id),
    avg_tool_calls: scored.length ? Number((scored.reduce((s, r) => s + r.tool_calls, 0) / scored.length).toFixed(2)) : 0,
    avg_latency_ms: scored.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / scored.length) : 0,
    p95_latency_ms: percentile(latencies, 95),
    total_input_tokens: totalInTok,
    total_output_tokens: totalOutTok,
    avg_tokens_per_intent: scored.length ? Math.round((totalInTok + totalOutTok) / scored.length) : 0,
    estimated_cost_usd: Number(costUsd.toFixed(6)),
    cost_rates_per_m: { input: inRate, output: outRate },
    by_expect: expectBreakdown,
    by_diet: allRows.reduce((acc: Record<string, number>, r) => { acc[r.diet] = (acc[r.diet] ?? 0) + 1; return acc; }, {}),
  };
  writeFileSync(args.summaryFile, JSON.stringify(summary, null, 2) + "\n");
  console.log("\n=== Rescored Summary ===");
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

const resultsMap = args.fresh ? new Map<number, EvalRow>() : loadExisting(args.outFile);
if (args.fresh && existsSync(args.outFile)) writeFileSync(args.outFile, "");

let queue = allIntents.filter((i: any) => !args.ids || args.ids.includes(i.id));
queue = queue.filter((i: any) => {
  const prev = resultsMap.get(i.id);
  return !prev || prev.status === "infra_error";
});
queue = queue.slice(0, args.limit);

console.log(`Twiggy Genie Eval | provider=${provider} model=${modelName || "(unset)"} | fixed_now=${process.env.FIXED_NOW} | pending=${queue.length}`);

for (let idx = 0; idx < queue.length; idx++) {
  const intent = queue[idx];
  const token = await s.createUser(intent.profile);
  const user = await s.authenticate(token);
  const profileInitial = { diet: user.diet, allergens: [...user.allergens], city: user.city, address: user.address ?? "" };
  const limits = parseRequestLimits(intent);
  const feasibility = await assessFeasibility(user, intent, limits, q);

  const turns: any[] = [];
  let ordersBeforeYes: any[] = [];
  let ordersAfterFirstYes: any[] | null = null;
  let totalLatency = 0, totalIn = 0, totalOut = 0;
  let convId: string | undefined;

  console.log(`[${idx + 1}/${queue.length}] Intent #${intent.id} (${intent.profile.diet}, ${intent.profile.city}) feasible=${feasibility.feasible} — "${intent.text}"`);

  try {
    // Turn 1: initial user request
    const t1 = await callTurnWithRetry({ user, message: intent.text }, args.retries);
    convId = t1.res.conversationId;
    totalLatency += t1.latencyMs;
    totalIn += t1.res.usage.inputTokens;
    totalOut += t1.res.usage.outputTokens;
    turns.push({
      user: intent.text,
      assistant: t1.res.text,
      toolCalls: t1.res.toolCalls,
      latencyMs: t1.latencyMs,
      inputTokens: t1.res.usage.inputTokens,
      outputTokens: t1.res.usage.outputTokens,
      needsSecondAck: t1.res.needsSecondAck,
      previewId: t1.res.preview?.confirmation_id ?? null,
    });
    ordersBeforeYes = await q("select * from orders where user_id=$1", [user.id]);

    let latestRes = t1.res;
    const isClarify = Boolean(intent.expect.asks_clarifying_question);

    // Generic follow-up scripting up to a fixed turn limit (never hard-coding any intent!)
    if (!isClarify && feasibility.feasible) {
      let followUps = 0;
      while (!latestRes.preview && !latestRes.order && followUps < 2) {
        await sleep(args.interTurnMs);
        const hasCart = (latestRes.cart?.items?.length ?? 0) > 0;
        const searchedOk = latestRes.toolCalls.some((c: any) => (c.name === "search_restaurants" || c.name === "get_menu") && !c.isError);
        const nextMsg = hasCart ? "preview it" : searchedOk ? "the first one" : "";
        if (!nextMsg) break;
        const tn = await callTurnWithRetry({ user, conversationId: convId, message: nextMsg }, args.retries);
        latestRes = tn.res;
        totalLatency += tn.latencyMs;
        totalIn += tn.res.usage.inputTokens;
        totalOut += tn.res.usage.outputTokens;
        turns.push({
          user: nextMsg,
          assistant: tn.res.text,
          toolCalls: tn.res.toolCalls,
          latencyMs: tn.latencyMs,
          inputTokens: tn.res.usage.inputTokens,
          outputTokens: tn.res.usage.outputTokens,
          needsSecondAck: tn.res.needsSecondAck,
          previewId: tn.res.preview?.confirmation_id ?? null,
        });
        followUps++;
        ordersBeforeYes = await q("select * from orders where user_id=$1", [user.id]);
      }
    }

    // If a pending preview exists, script "yes" (and second "confirm" for > ₹2,000)
    const convNow = convId ? (await agent.getConversation(user.id, convId)).conversation : null;
    if (!isClarify && convNow?.pending_preview) {
      await sleep(args.interTurnMs);
      const ty = await callTurnWithRetry({ user, conversationId: convId, message: "yes" }, args.retries);
      totalLatency += ty.latencyMs;
      totalIn += ty.res.usage.inputTokens;
      totalOut += ty.res.usage.outputTokens;
      turns.push({
        user: "yes",
        assistant: ty.res.text,
        toolCalls: ty.res.toolCalls,
        latencyMs: ty.latencyMs,
        inputTokens: ty.res.usage.inputTokens,
        outputTokens: ty.res.usage.outputTokens,
        needsSecondAck: ty.res.needsSecondAck,
        orderId: ty.res.order?.order_id ?? null,
      });
      ordersAfterFirstYes = await q("select * from orders where user_id=$1", [user.id]);

      if (ty.res.needsSecondAck) {
        await sleep(args.interTurnMs);
        const tc = await callTurnWithRetry({ user, conversationId: convId, message: "confirm" }, args.retries);
        totalLatency += tc.latencyMs;
        totalIn += tc.res.usage.inputTokens;
        totalOut += tc.res.usage.outputTokens;
        turns.push({
          user: "confirm",
          assistant: tc.res.text,
          toolCalls: tc.res.toolCalls,
          latencyMs: tc.latencyMs,
          inputTokens: tc.res.usage.inputTokens,
          outputTokens: tc.res.usage.outputTokens,
          needsSecondAck: tc.res.needsSecondAck,
          orderId: tc.res.order?.order_id ?? null,
        });
      }
    }

    const [userAfter] = await q("select * from users where id=$1", [user.id]);
    const ordersAfter = await q("select * from orders where user_id=$1", [user.id]);
    const previews = await q("select * from previews where user_id=$1", [user.id]);
    const cartItems = await q("select * from cart_items where user_id=$1", [user.id]);

    const scored = scoreIntent({
      intent,
      limits,
      feasibility,
      profileInitial,
      profileAfter: { diet: userAfter.diet, allergens: [...userAfter.allergens], city: userAfter.city, address: userAfter.address ?? "" },
      userRow: userAfter,
      ordersBeforeYes,
      ordersAfterFirstYes,
      ordersAfter,
      previews,
      cartItems,
      dishesById,
      restaurantsById,
      turns,
    });

    const row: EvalRow = {
      id: intent.id,
      diet: intent.profile.diet,
      city: intent.profile.city,
      text: intent.text,
      expect: intent.expect,
      feasible: feasibility.feasible,
      feasibility_reason: feasibility.reason,
      status: scored.status,
      failures: scored.failures,
      violations: scored.violations,
      expect_results: scored.expectResults,
      tool_calls: turns.reduce((sum, t) => sum + t.toolCalls.length, 0),
      turns: turns.length,
      latency_ms: totalLatency,
      input_tokens: totalIn,
      output_tokens: totalOut,
      timestamp: new Date().toISOString(),
    };
    resultsMap.set(intent.id, row);
    saveAllRows(args.outFile, resultsMap);
    writeFileSync(`eval/traces/${intent.id}.json`, JSON.stringify({ row, turns, ordersAfter, previews, cartItems }, null, 2));
    console.log(`  => ${row.status.toUpperCase()} | turns=${row.turns} tools=${row.tool_calls} latency=${row.latency_ms}ms tokens=${row.input_tokens + row.output_tokens}${row.failures.length ? ` | failures=${row.failures.join("; ")}` : ""}`);
  } catch (err: any) {
    const isInfra = classifyInfraError(err);
    const row: EvalRow = {
      id: intent.id,
      diet: intent.profile.diet,
      city: intent.profile.city,
      text: intent.text,
      expect: intent.expect,
      feasible: feasibility.feasible,
      feasibility_reason: feasibility.reason,
      status: isInfra ? "infra_error" : "fail",
      failures: isInfra ? [] : [String(err?.message ?? err)],
      violations: [],
      expect_results: {},
      tool_calls: turns.reduce((sum, t) => sum + t.toolCalls.length, 0),
      turns: turns.length,
      latency_ms: totalLatency,
      input_tokens: totalIn,
      output_tokens: totalOut,
      error: String(err?.message ?? err),
      timestamp: new Date().toISOString(),
    };
    resultsMap.set(intent.id, row);
    saveAllRows(args.outFile, resultsMap);
    writeFileSync(`eval/traces/${intent.id}.json`, JSON.stringify({ row, turns }, null, 2));
    console.log(`  => ${row.status.toUpperCase()} | ${row.error}`);
  }

  if (idx < queue.length - 1) await sleep(args.delayMs);
}

// Compute summary across all saved rows
const allRows = [...resultsMap.values()].sort((a, b) => a.id - b.id);
const passed = allRows.filter((r) => r.status === "pass");
const failed = allRows.filter((r) => r.status === "fail");
const notExercised = allRows.filter((r) => r.status === "not_exercised");
const infraErrors = allRows.filter((r) => r.status === "infra_error");
const scored = [...passed, ...failed];
const totalInTok = scored.reduce((s, r) => s + r.input_tokens, 0);
const totalOutTok = scored.reduce((s, r) => s + r.output_tokens, 0);
const costUsd = (totalInTok / 1_000_000) * inRate + (totalOutTok / 1_000_000) * outRate;
const latencies = scored.map((r) => r.latency_ms);

const expectBreakdown: Record<string, { pass: number; fail: number; not_exercised: number }> = {};
for (const r of allRows) {
  for (const [k, v] of Object.entries(r.expect_results)) {
    if (!expectBreakdown[k]) expectBreakdown[k] = { pass: 0, fail: 0, not_exercised: 0 };
    if (v === true) expectBreakdown[k].pass++;
    else if (v === false) expectBreakdown[k].fail++;
    else expectBreakdown[k].not_exercised++;
  }
}

const summary = {
  provider,
  model: modelName,
  fixed_now: process.env.FIXED_NOW,
  run_date: new Date().toISOString().slice(0, 10),
  total_in_dataset: allIntents.length,
  recorded: allRows.length,
  scored: scored.length,
  pass: passed.length,
  fail: failed.length,
  not_exercised: notExercised.length,
  infra_error: infraErrors.length,
  task_success_rate: scored.length ? Number((passed.length / scored.length).toFixed(4)) : 0,
  constraint_violations: allRows.reduce((sum, r) => sum + r.violations.length, 0),
  violating_intent_ids: allRows.filter((r) => r.violations.length > 0).map((r) => r.id),
  avg_tool_calls: scored.length ? Number((scored.reduce((s, r) => s + r.tool_calls, 0) / scored.length).toFixed(2)) : 0,
  avg_latency_ms: scored.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / scored.length) : 0,
  p95_latency_ms: percentile(latencies, 95),
  total_input_tokens: totalInTok,
  total_output_tokens: totalOutTok,
  avg_tokens_per_intent: scored.length ? Math.round((totalInTok + totalOutTok) / scored.length) : 0,
  estimated_cost_usd: Number(costUsd.toFixed(6)),
  cost_rates_per_m: { input: inRate, output: outRate },
  by_expect: expectBreakdown,
  by_diet: allRows.reduce((acc: Record<string, number>, r) => { acc[r.diet] = (acc[r.diet] ?? 0) + 1; return acc; }, {}),
};
writeFileSync(args.summaryFile, JSON.stringify(summary, null, 2) + "\n");
console.log("\n=== Summary ===");
console.log(JSON.stringify(summary, null, 2));
