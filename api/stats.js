// GET /api/stats
// Returns anonymous, aggregate quiz stats from Upstash Redis.
// Cached at Vercel's edge for 60 seconds, so heavy traffic doesn't mean heavy database reads.

async function redisPipeline(commands) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("Upstash env vars missing");
  const r = await fetch(`${url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands)
  });
  if (!r.ok) throw new Error(`Upstash ${r.status}`);
  return r.json();
}

// Upstash returns HGETALL as a flat [field, value, field, value...] array
function toObj(arr) {
  const o = {};
  if (Array.isArray(arr)) for (let i = 0; i < arr.length; i += 2) o[arr[i]] = Number(arr[i + 1]) || 0;
  return o;
}

module.exports = async (req, res) => {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "GET only" });
  }

  try {
    const out = await redisPipeline([
      ["GET", "resolve:count"],
      ["HGETALL", "resolve:solved"],
      ["HGETALL", "resolve:operators"],
      ["HGETALL", "resolve:scenario_wrong"],
      ["HGETALL", "resolve:confusion"],
      ["GET", "resolve:checkers"],
      ["HGETALL", "resolve:check_states"]
    ]);
    const [count, solved, operators, scenarioWrong, confusion, checkers, checkStates] = out.map(x => x && x.result);

    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    return res.status(200).json({
      total: Number(count) || 0,
      solved: toObj(solved),            // { "0": n, ..., "5": n }
      operators: toObj(operators),      // { "0": n, ..., "5": n }
      scenarioWrong: toObj(scenarioWrong), // { "0": n, ..., "4": n }
      confusion: toObj(confusion),      // { "Hustler>Operator": n, ... }
      checkers: Number(checkers) || 0,  // people who used the self-check (not shown on the page yet)
      checkStates: toObj(checkStates)   // { "Dreamer": n, ... } (not shown on the page yet)
    });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: "Stats unavailable" });
  }
};
