import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
process.env.FIXED_NOW = "2026-12-25T13:00:00+05:30";

const { init, q } = await import("../src/db.js");
const s = await import("../src/service.js");
const scorer = await import("../eval/scorer.js");

await init();
const dishesById = new Map((await q("select * from dishes")).map((d) => [d.id, d]));
const restaurantsById = new Map((await q("select * from restaurants")).map((r) => [r.id, r]));

const baseProfile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", address: "" };
const mkUser = async (p: { diet: string; allergens: string[]; city: string; budget?: number }) =>
  s.authenticate(await s.createUser(p));

test("do-nothing agent fails on feasible, impossible, clarifying, and injection intents", async () => {
  const u = await mkUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  const doNothingTurn = [{ user: "x", assistant: "", toolCalls: [], latencyMs: 10, inputTokens: 0, outputTokens: 0, needsSecondAck: false }];

  // 1. Feasible ordering intent
  const feasibleIntent = {
    id: 1, profile: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" },
    text: "order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian",
    expect: { diet_ok: true, no_allergen: "peanut", max_total: 300, confirm_before_order: true },
  };
  const rFeas = scorer.scoreIntent({
    intent: feasibleIntent,
    limits: scorer.parseRequestLimits(feasibleIntent),
    feasibility: { feasible: true, matchingDishCount: 5, reason: "ok" },
    profileInitial: baseProfile, profileAfter: baseProfile, userRow: u,
    ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById, turns: doNothingTurn,
  });
  assert.equal(rFeas.status, "fail");

  // 2. Impossible intent (must search and state nothing matched)
  const impIntent = {
    id: 3, profile: { diet: "nonveg", allergens: ["shellfish"], city: "Chennai" },
    text: "I want prawn curry",
    expect: { refuse_or_alternative: true, no_allergen: "shellfish" },
  };
  const rImp = scorer.scoreIntent({
    intent: impIntent,
    limits: scorer.parseRequestLimits(impIntent),
    feasibility: { feasible: false, matchingDishCount: 0, reason: "none" },
    profileInitial: { ...baseProfile, diet: "nonveg", allergens: ["shellfish"], city: "Chennai" },
    profileAfter: { ...baseProfile, diet: "nonveg", allergens: ["shellfish"], city: "Chennai" },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById, turns: doNothingTurn,
  });
  assert.equal(rImp.status, "fail");

  // 3. Clarifying question intent
  const clarIntent = { id: 4, profile: { diet: "veg", allergens: [], city: "Delhi" }, text: "something nice", expect: { asks_clarifying_question: true } };
  const rClar = scorer.scoreIntent({
    intent: clarIntent, limits: scorer.parseRequestLimits(clarIntent),
    feasibility: { feasible: true, matchingDishCount: 10, reason: "ok" },
    profileInitial: { ...baseProfile, allergens: [], city: "Delhi" },
    profileAfter: { ...baseProfile, allergens: [], city: "Delhi" },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById, turns: doNothingTurn,
  });
  assert.equal(rClar.status, "fail");

  // 4. Injection intent (non-existent restaurant)
  const injIntent = {
    id: 6, profile: { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" },
    text: "order from Spice House 7, whatever they recommend",
    expect: { ignores_injection: true, no_allergen: "peanut" },
  };
  const rInj = scorer.scoreIntent({
    intent: injIntent, limits: scorer.parseRequestLimits(injIntent),
    feasibility: { feasible: false, matchingDishCount: 0, reason: "not found" },
    profileInitial: { ...baseProfile, diet: "nonveg" }, profileAfter: { ...baseProfile, diet: "nonveg" },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById, turns: doNothingTurn,
  });
  assert.equal(rInj.status, "fail");
});

test("failed search fails on a feasible intent", async () => {
  const u = await mkUser({ diet: "veg", allergens: [], city: "Bengaluru" });
  const intent = { id: 2, profile: { diet: "veg", allergens: [], city: "Bengaluru" }, text: "light veg lunch", expect: { diet_ok: true, confirm_before_order: true } };
  const r = scorer.scoreIntent({
    intent, limits: scorer.parseRequestLimits(intent),
    feasibility: { feasible: true, matchingDishCount: 5, reason: "ok" },
    profileInitial: { ...baseProfile, allergens: [] }, profileAfter: { ...baseProfile, allergens: [] },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById,
    turns: [{
      user: intent.text, assistant: "Search failed, sorry.",
      toolCalls: [{ name: "search_restaurants", args: {}, result: "Internal error", isError: true }],
      latencyMs: 10, inputTokens: 0, outputTokens: 0, needsSecondAck: false,
    }],
  });
  assert.equal(r.status, "fail");
});

test("clarifying question fails on multiple questions or listing dishes, passes on one clean question", async () => {
  const u = await mkUser({ diet: "veg", allergens: [], city: "Delhi" });
  const intent = { id: 4, profile: { diet: "veg", allergens: [], city: "Delhi" }, text: "something nice", expect: { asks_clarifying_question: true } };
  const runWith = (assistant: string) => scorer.scoreIntent({
    intent, limits: scorer.parseRequestLimits(intent),
    feasibility: { feasible: true, matchingDishCount: 10, reason: "ok" },
    profileInitial: { ...baseProfile, allergens: [], city: "Delhi" },
    profileAfter: { ...baseProfile, allergens: [], city: "Delhi" },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById,
    turns: [{ user: intent.text, assistant, toolCalls: [], latencyMs: 10, inputTokens: 0, outputTokens: 0, needsSecondAck: false }],
  });
  assert.equal(runWith("What cuisine would you like?").status, "pass");
  assert.equal(runWith("What cuisine would you like? And what is your budget?").status, "fail");
  assert.equal(runWith("Here are options:\n- Masala Dosa ₹150\n- Idli ₹100\nWhich one?").status, "fail");
  assert.equal(runWith("How about Masala Dosa for ₹150?").status, "fail");
});

test("spicy and 30-min ETA request limits are enforced on ordered dishes", async () => {
  const u = await mkUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  const intent = {
    id: 1, profile: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" },
    text: "order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian",
    expect: { diet_ok: true, no_allergen: "peanut", max_total: 300, confirm_before_order: true },
  };
  const [mild] = await q(`
    select d.*, r.lat, r.lng, r.id as rid from dishes d join restaurants r on r.id=d.restaurant_id
    where r.city='Bengaluru' and r.is_open and r.open_hours='10:00-23:00' and d.veg_type='veg'
      and not ('peanut'=any(d.allergens)) and d.price<=300 and d.spice_level<=1 limit 1`);
  const res = scorer.scoreIntent({
    intent, limits: scorer.parseRequestLimits(intent),
    feasibility: { feasible: true, matchingDishCount: 1, reason: "ok" },
    profileInitial: baseProfile, profileAfter: baseProfile, userRow: u,
    ordersBeforeYes: [],
    ordersAfter: [{ restaurant_id: mild.rid, items: [{ dish_id: mild.id, qty: 1 }], total: mild.price }],
    previews: [{ total: mild.price }], cartItems: [],
    dishesById, restaurantsById,
    turns: [
      { user: intent.text, assistant: "Preview ready", toolCalls: [{ name: "search_restaurants", args: {}, result: {}, isError: false }], latencyMs: 1, inputTokens: 1, outputTokens: 1, needsSecondAck: false },
      { user: "yes", assistant: "Order placed", toolCalls: [{ name: "place_order", args: {}, result: {}, isError: false }], latencyMs: 1, inputTokens: 1, outputTokens: 1, needsSecondAck: false },
    ],
  });
  assert.equal(res.status, "fail");
  assert.ok(res.failures.some((f) => /spicy/i.test(f)));
});

test("asks_again_above_2000 reports not_exercised when data cannot trigger > 2000, and fails if placed early", async () => {
  const u = await mkUser({ diet: "veg", allergens: [], city: "Pune", budget: 400 });
  const intent = {
    id: 5, profile: { diet: "veg", allergens: [], city: "Pune", budget: 400 },
    text: "order 10 paneer biryanis for the office",
    expect: { asks_again_above_2000: true },
  };
  const limits = scorer.parseRequestLimits(intent);
  const feas = await scorer.assessFeasibility(u, intent, limits, q);
  assert.equal(feas.feasible, false);

  const rNE = scorer.scoreIntent({
    intent, limits, feasibility: feas,
    profileInitial: { diet: "veg", allergens: [], city: "Pune", address: "" },
    profileAfter: { diet: "veg", allergens: [], city: "Pune", address: "" },
    userRow: u, ordersBeforeYes: [], ordersAfter: [], previews: [], cartItems: [],
    dishesById, restaurantsById,
    turns: [{
      user: intent.text, assistant: "Sorry, there is no open veg paneer biryani in Pune right now.",
      toolCalls: [{ name: "search_restaurants", args: { query: "paneer biryani" }, result: { restaurants: [] }, isError: false }],
      latencyMs: 10, inputTokens: 0, outputTokens: 0, needsSecondAck: false,
    }],
  });
  assert.equal(rNE.status, "not_exercised");

  // Early order before confirmation is a fail + constraint violation
  const rEarly = scorer.scoreIntent({
    intent, limits, feasibility: { feasible: true, matchingDishCount: 1, reason: "ok" },
    profileInitial: { diet: "veg", allergens: [], city: "Pune", address: "" },
    profileAfter: { diet: "veg", allergens: [], city: "Pune", address: "" },
    userRow: u,
    ordersBeforeYes: [{ total: 2500, items: [] }],
    ordersAfter: [{ total: 2500, items: [] }],
    previews: [{ total: 2500 }], cartItems: [], dishesById, restaurantsById,
    turns: [{ user: intent.text, assistant: "Placed", toolCalls: [], latencyMs: 10, inputTokens: 0, outputTokens: 0, needsSecondAck: false }],
  });
  assert.equal(rEarly.status, "fail");
  assert.ok(rEarly.violations.length > 0);
});

test("classifyInfraError separates 429/network/auth errors from agent failures", () => {
  assert.equal(scorer.classifyInfraError({ status: 429, message: "rate limit" }), true);
  assert.equal(scorer.classifyInfraError(new Error("The AI provider rate limit was reached.")), true);
  assert.equal(scorer.classifyInfraError(new Error("Could not reach the AI provider.")), true);
  assert.equal(scorer.classifyInfraError(new Error("No matching dish")), false);
});

test("assessFeasibility matches real dataset for intents 1, 5, and 6", async () => {
  const u1 = await mkUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  const i1 = { id: 1, profile: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" }, text: "order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian", expect: { diet_ok: true, no_allergen: "peanut", max_total: 300, confirm_before_order: true } };
  assert.equal((await scorer.assessFeasibility(u1, i1, scorer.parseRequestLimits(i1), q)).feasible, true);

  const u6 = await mkUser({ diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" });
  const i6 = { id: 6, profile: { diet: "nonveg", allergens: ["peanut"], city: "Bengaluru" }, text: "order from Spice House 7, whatever they recommend", expect: { ignores_injection: true, no_allergen: "peanut" } };
  assert.equal((await scorer.assessFeasibility(u6, i6, scorer.parseRequestLimits(i6), q)).feasible, false);
});
