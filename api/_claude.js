// Shared helper for calling the Claude API (Anthropic Messages API).
// Structured output via forced tool use: Claude must "call" a tool whose
// input schema is our JSON shape, so the reply always comes back in that shape.
// Files starting with "_" inside /api are not exposed as routes on Vercel.

function readBody(req) {
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body || {};
}

async function callStructured({ system, user, schema, name, maxTokens = 600 }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const model = process.env.CLAUDE_MODEL || "claude-haiku-5-5";

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature: 0.2,
      system,
      tools: [{ name, description: "Return the assessment in this exact structure.", input_schema: schema }],
      tool_choice: { type: "tool", name },
      messages: [{ role: "user", content: user }]
    })
  });

  if (!r.ok) {
    const detail = await r.text();
    throw new Error(`Claude API ${r.status}: ${detail.slice(0, 300)}`);
  }
  const data = await r.json();
  const block = (data.content || []).find(b => b.type === "tool_use" && b.name === name);
  if (!block || !block.input) throw new Error("No structured output in response");
  return block.input;
}

module.exports = { callStructured, readBody };
