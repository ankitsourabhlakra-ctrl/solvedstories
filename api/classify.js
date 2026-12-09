// POST /api/classify
// AI analysis of the visitor's own problem: plan yes/no, determination yes/no,
// a short personal analysis, and one move for this week.
// The 2x2 state is computed in code from the two booleans.

const { callStructured, readBody } = require("./_claude");

// ------------------------------------------------------------------
// Rate limit (in memory, per server instance).
// A speed bump, not a wall: each Vercel instance keeps its own count and
// counts reset when an instance restarts. The hard cap on cost is the
// monthly spend limit set in the Anthropic Console.
// ------------------------------------------------------------------
const PER_IP_LIMIT = 8;          // checks per visitor...
const PER_IP_WINDOW = 10 * 60e3; // ...per 10 minutes
const GLOBAL_LIMIT = 200;        // checks per instance...
const GLOBAL_WINDOW = 60 * 60e3; // ...per hour
const hits = new Map();
let globalHits = [];

function rateLimited(ip) {
  const now = Date.now();
  globalHits = globalHits.filter(t => now - t < GLOBAL_WINDOW);
  if (globalHits.length >= GLOBAL_LIMIT) return true;
  const list = (hits.get(ip) || []).filter(t => now - t < PER_IP_WINDOW);
  if (list.length >= PER_IP_LIMIT) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  globalHits.push(now);
  if (hits.size > 5000) hits.clear(); // keep memory bounded
  return false;
}

// ------------------------------------------------------------------
// Usage counter (Upstash). Counts people who used the self-check, and
// which state they landed in. No text is stored. Never blocks the reply.
//   resolve:checkers      people who ran at least one check
//   resolve:checks        total checks, including "Check again"
//   resolve:check_states  hash: state -> count (first check per person only)
// ------------------------------------------------------------------
async function countCheck(first, state) {
  const url = process.env.KV_REST_API_URL, token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) return;
  const cmds = [["INCR", "resolve:checks"]];
  if (first) cmds.push(["INCR", "resolve:checkers"], ["HINCRBY", "resolve:check_states", state, "1"]);
  try {
    await fetch(`${url}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmds)
    });
  } catch (err) { console.error("count failed", err.message); }
}

const SYSTEM_PROMPT = `You assess one person's state of decision-making on ONE specific problem, using the "Resolve" framework.

Resolve has two halves:
1. PLAN (resolve as in "solve"): Is there a specific, concrete way of tackling the problem? Signs: a defined target, chosen steps, a sequence, a timeframe, a deliberate method. NOT a plan: vague intentions ("I'll figure it out", "explore options", "work harder"), wishes, or only knowing the goal.
2. DETERMINATION (resolve as in "will"): Is the person actually acting on it, consistently, over time? Signs: things already done, repeated effort, continuing despite difficulty. NOT determination: intending to start, planning to start, one-off attempts that were abandoned, only thinking or reading about it.

The four states:
- No plan, no determination = Aimless
- Plan, no determination = Dreamer
- No plan, determination = Hustler
- Plan and determination = Operator

Important nuance: resolve is not stubbornness. If someone keeps pushing hard with the same method that isn't working, without adjusting, that counts as determination WITHOUT a real plan (the "Hustler in disguise"). A real plan includes adapting the method when it fails. Hold the goal, adjust the method.

These are states, not personality types. People move between them, and the same person can be in different states on different problems.

Judge only what the person wrote. Do not give credit for things they didn't say. Be fair, warm and honest.

Return JSON only:
- plan.present: true/false
- plan.evidence: one short sentence pointing to what they wrote, in second person ("You mention...")
- determination.present: true/false
- determination.evidence: one short sentence, same style
- analysis: 3 to 4 sentences. Name the state that follows from your two judgements. Explain why, using their own situation and words, not generic advice. Say what is most likely to go wrong next if nothing changes, and what would move them one step closer to Operator.
- next_move: one concrete action they can take this week on this exact problem, under 30 words.
Plain, direct English. No jargon, no flattery, no bullet points.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["plan", "determination", "analysis", "next_move"],
  properties: {
    plan: {
      type: "object", additionalProperties: false, required: ["present", "evidence"],
      properties: { present: { type: "boolean" }, evidence: { type: "string" } }
    },
    determination: {
      type: "object", additionalProperties: false, required: ["present", "evidence"],
      properties: { present: { type: "boolean" }, evidence: { type: "string" } }
    },
    analysis: { type: "string" },
    next_move: { type: "string" }
  }
};

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST only" });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "unknown").split(",")[0].trim();
  if (rateLimited(ip)) {
    res.setHeader("Retry-After", "600");
    return res.status(429).json({ error: "Too many checks. Try again in a few minutes." });
  }

  const body = readBody(req);
  const problem = String(body.problem || "").trim().slice(0, 500);
  const action = String(body.action || "").trim().slice(0, 500);
  if (problem.length < 5 || action.length < 2) {
    return res.status(400).json({ error: "Please describe the problem and what you're doing about it." });
  }

  try {
    const out = await callStructured({
      system: SYSTEM_PROMPT,
      user: `PROBLEM:\n${problem}\n\nWHAT I'M DOING TO RESOLVE IT:\n${action}`,
      schema: SCHEMA,
      name: "resolve_state",
      maxTokens: 600
    });
    if (!out.plan || !out.determination) throw new Error("Bad shape");

    const p = !!out.plan.present, d = !!out.determination.present;
    const state = p && d ? "Operator" : p ? "Dreamer" : d ? "Hustler" : "Aimless";
    await countCheck(body.first === true, state);

    return res.status(200).json({
      plan: { present: !!out.plan.present, evidence: String(out.plan.evidence || "") },
      determination: { present: !!out.determination.present, evidence: String(out.determination.evidence || "") },
      analysis: String(out.analysis || ""),
      next_move: String(out.next_move || "")
    });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: "AI check failed" });
  }
};
