// POST /api/save
// Saves one anonymous quiz result to Upstash Redis, for stats later.
// No name, no self-check text, no IP stored. If saving fails, the quiz
// carries on normally (the page never waits on this).
//
// What gets stored:
//   resolve:results            list of raw results (JSON), newest first, capped
//   resolve:count              total completions
//   resolve:solved             hash: perfect-scenario count (0-5) -> how many people
//   resolve:scenario_wrong     hash: scenario index (0-4) -> people who got it wrong
//   resolve:operator_missed    hash: scenario index (0-4) -> people who missed the Operator
//   resolve:confusion          hash: "Actual>Chosen" (e.g. "Hustler>Operator") -> count
//   resolve:daily              hash: YYYY-MM-DD (IST) -> completions that day
//   resolve:operators          hash: Operators spotted (0-5) -> how many people

const LABELS = ["Aimless", "Dreamer", "Hustler", "Operator"];
const SCENARIOS = 5;
const MAX_RAW = 50000;

// Light rate limit, same idea as /api/classify (per instance, in memory)
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 10 * 60e3);
  if (list.length >= 6) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

function readBody(req) {
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body || {};
}

async function redisPipeline(commands) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("Upstash env vars missing");
  const r = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands)
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST only" });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "unknown").split(",")[0].trim();
  if (rateLimited(ip)) return res.status(429).json({ error: "Too many" });

  // ---- Validate: only accept the exact shape the quiz sends ----
  const b = readBody(req);
  const perScenario = Array.isArray(b.perScenario) ? b.perScenario.map(Number) : [];
  const operatorHit = Array.isArray(b.operatorHit) ? b.operatorHit.map(Boolean) : [];
  const mistakes = Array.isArray(b.mistakes) ? b.mistakes : [];

  const valid =
    perScenario.length === SCENARIOS &&
    perScenario.every(n => Number.isInteger(n) && n >= 0 && n <= 4 && n !== 3) && // 3 of 4 is impossible
    operatorHit.length === SCENARIOS &&
    mistakes.length <= 20 &&
    mistakes.every(m => Number.isInteger(m.s) && m.s >= 0 && m.s < SCENARIOS &&
                        LABELS.includes(m.a) && LABELS.includes(m.c) && m.a !== m.c);
  if (!valid) return res.status(400).json({ error: "Invalid result" });

  const solved = perScenario.filter(n => n === 4).length;
  const matches = perScenario.reduce((a, n) => a + n, 0);
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST date

  const record = {
    t: new Date().toISOString(),
    solved,
    matches,
    perScenario,
    operatorHit,
    mistakes: mistakes.map(m => ({ s: m.s, a: m.a, c: m.c })),
    src: String(b.src || "").slice(0, 40) // e.g. utm_source, if present
  };

  const cmds = [
    ["LPUSH", "resolve:results", JSON.stringify(record)],
    ["LTRIM", "resolve:results", "0", String(MAX_RAW - 1)],
    ["INCR", "resolve:count"],
    ["HINCRBY", "resolve:solved", String(solved), "1"],
    ["HINCRBY", "resolve:daily", day, "1"],
    ["HINCRBY", "resolve:operators", String(operatorHit.filter(Boolean).length), "1"]
  ];
  perScenario.forEach((n, i) => { if (n < 4) cmds.push(["HINCRBY", "resolve:scenario_wrong", String(i), "1"]); });
  operatorHit.forEach((hit, i) => { if (!hit) cmds.push(["HINCRBY", "resolve:operator_missed", String(i), "1"]); });
  record.mistakes.forEach(m => cmds.push(["HINCRBY", "resolve:confusion", `${m.a}>${m.c}`, "1"]));

  try {
    await redisPipeline(cmds);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: "Save failed" });
  }
};
