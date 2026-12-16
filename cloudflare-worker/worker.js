/**
 * NeuralRoute free AI gateway: a Cloudflare Worker.
 *
 * The NeuralRoute site (GitHub Pages) sends each chat here. The Worker answers
 * with a free Cloudflare Workers AI model (no API key: it uses the Worker's
 * "AI" binding), so visitors get real AI answers without signing in.
 *
 * Endpoints
 *   GET  /health    -> {"ok":true,...}   (no AI call, costs nothing)
 *   POST /api/chat  -> server-sent events:
 *        data: {"meta":{"model":"@cf/...","label":"Llama 3.3 70B","host":"Cloudflare Workers AI"}}
 *        data: {"t":"text chunk"}   (repeated)
 *        data: [DONE]
 *
 * Settings (Worker -> Settings -> Variables and Secrets), all optional:
 *   ALLOWED_ORIGINS  comma list of sites allowed to call this Worker
 *                    (default: https://mohammadalblooshi1.github.io)
 *   MODELS_GENERAL / MODELS_FAST / MODELS_CODE
 *                    comma lists of Workers AI model IDs, tried in order
 *   GROQ_API_KEY     (secret) free Groq key, used only if every Cloudflare model fails
 *   GROQ_MODEL       Groq model ID (default: llama-3.3-70b-versatile)
 */

const DEFAULT_ORIGINS = ["https://mohammadalblooshi1.github.io"];

const DEFAULT_MODELS = {
  general: [
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/mistralai/mistral-small-3.1-24b-instruct",
    "@cf/meta/llama-3.1-8b-instruct"
  ],
  fast: [
    "@cf/meta/llama-3.1-8b-instruct-fast",
    "@cf/meta/llama-3.1-8b-instruct",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
  ],
  code: [
    "@cf/qwen/qwen2.5-coder-32b-instruct",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-3.1-8b-instruct"
  ]
};

const MAX_MESSAGES = 12;
const MAX_CHARS = 6000;
const MAX_SYSTEM_CHARS = 12000;
const MAX_OUTPUT_TOKENS = 1200;
const RATE_LIMIT = { requests: 20, windowMs: 60_000 };

const SYSTEM_PROMPT =
  "You are NeuralRoute, a helpful AI assistant inside the NeuralRoute multi-model routing platform. " +
  "Answer clearly and accurately. Use short paragraphs and lists when they help. " +
  "Reply in the user's language. If you are not sure about a fact, say so instead of guessing.";

/* ---------------- helpers ---------------- */

const list = (value, fallback) =>
  value ? String(value).split(",").map(s => s.trim()).filter(Boolean) : fallback;

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = list(env.ALLOWED_ORIGINS, DEFAULT_ORIGINS);
  if (allowed.includes("*")) return origin || "*";
  if (allowed.includes(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin; // local testing
  return null;
}

function corsHeaders(origin) {
  return origin
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin"
      }
    : { Vary: "Origin" };
}

const json = (data, status, headers) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
  });

// Best-effort per-visitor limit (per Worker instance). The daily free
// allowance is the real cap: on the Free plan Cloudflare never bills you.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT.windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > RATE_LIMIT.requests;
}

function cleanMessages(body) {
  const raw = Array.isArray(body && body.messages) ? body.messages : [];
  const system = raw
    .filter(m => m && m.role === "system" && typeof m.content === "string")
    .map(m => m.content)
    .join("\n\n")
    .slice(0, MAX_SYSTEM_CHARS);
  const chat = raw
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-MAX_MESSAGES)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  while (chat.length && chat[0].role !== "user") chat.shift();
  if (!chat.length || chat[chat.length - 1].role !== "user") return null;
  return [{ role: "system", content: SYSTEM_PROMPT + (system ? "\n\n" + system : "") }, ...chat];
}

// Pick a model group from what the NeuralRoute router chose.
function modelGroup(routed, messages) {
  const caps = Array.isArray(routed && routed.caps) ? routed.caps : [];
  const tier = String((routed && routed.tier) || "");
  const last = messages[messages.length - 1].content.toLowerCase();
  if (caps[0] === "code" || /```|\b(function|python|javascript|sql|bug|debug|code)\b/.test(last)) return "code";
  if (tier === "efficient" || caps[0] === "fast_tasks") return "fast";
  return "general";
}

const labelFor = id =>
  id
    .replace(/^@cf\/[^/]+\//, "")
    .replace(/-instruct.*$|-it$/, "")
    .replace(/-/g, " ")
    .replace(/\b(\w)/g, c => c.toUpperCase())
    .replace(/(\d)b\b/gi, "$1B");

/* ---------------- streaming ---------------- */

// Turn an upstream SSE stream into NeuralRoute's simple {"t": "..."} events.
function relay(upstream, meta, pickText) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  const send = (controller, obj) => controller.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\n\n"));

  return upstream.pipeThrough(
    new TransformStream({
      start(controller) {
        send(controller, { meta });
      },
      transform(chunk, controller) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const text = pickText(JSON.parse(data));
            if (text) send(controller, { t: text });
          } catch (e) {
            /* ignore partial or non-JSON lines */
          }
        }
      },
      flush(controller) {
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
      }
    })
  );
}

const pickWorkersAI = j =>
  typeof j.response === "string"
    ? j.response
    : (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content) || "";

const pickOpenAI = j => (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content) || "";

async function askWorkersAI(env, models, messages) {
  const errors = [];
  for (const model of models) {
    try {
      const stream = await env.AI.run(model, { messages, stream: true, max_tokens: MAX_OUTPUT_TOKENS });
      if (stream && typeof stream.pipeThrough === "function") {
        return relay(stream, { model, label: labelFor(model), host: "Cloudflare Workers AI" }, pickWorkersAI);
      }
      errors.push(model + ": no stream returned");
    } catch (e) {
      errors.push(model + ": " + ((e && e.message) || e));
    }
  }
  const err = new Error(errors.join(" | "));
  err.tried = errors;
  throw err;
}

async function askGroq(env, messages) {
  const model = env.GROQ_MODEL || "llama-3.3-70b-versatile";
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.GROQ_API_KEY },
    body: JSON.stringify({ model, messages, stream: true, max_tokens: MAX_OUTPUT_TOKENS })
  });
  if (!res.ok || !res.body) throw new Error("Groq HTTP " + res.status);
  return relay(res.body, { model, label: labelFor(model), host: "Groq (free tier)" }, pickOpenAI);
}

/* ---------------- handler ---------------- */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request, env);
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: origin ? 204 : 403, headers: cors });
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return json(
        { ok: true, name: "NeuralRoute gateway", ai: Boolean(env.AI), backup: Boolean(env.GROQ_API_KEY) },
        200,
        cors
      );
    }

    if (url.pathname !== "/api/chat") return json({ error: "Not found" }, 404, cors);
    if (request.method !== "POST") return json({ error: "Use POST" }, 405, cors);
    if (!origin) return json({ error: "This site is not allowed to use the NeuralRoute gateway." }, 403, cors);
    if (!env.AI) return json({ error: "Workers AI binding \"AI\" is missing. Add it under Settings -> Bindings." }, 503, cors);

    const ip = request.headers.get("CF-Connecting-IP") || "anon";
    if (rateLimited(ip)) return json({ error: "Too many messages. Please wait a minute." }, 429, cors);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "Bad request" }, 400, cors);
    }
    const messages = cleanMessages(body);
    if (!messages) return json({ error: "Ask me something first." }, 400, cors);

    const group = modelGroup(body.routed, messages);
    const models = list(env["MODELS_" + group.toUpperCase()], DEFAULT_MODELS[group]);

    let stream;
    try {
      stream = await askWorkersAI(env, models, messages);
    } catch (cfError) {
      if (env.GROQ_API_KEY) {
        try {
          stream = await askGroq(env, messages);
        } catch (groqError) {
          return json({ error: "No free model is available right now. Please try again later." }, 503, cors);
        }
      } else {
        const quota = /4006|neuron|quota|limit/i.test(cfError.message);
        return json(
          { error: quota ? "Today's free AI allowance is used up. It resets at midnight UTC." : "No free model is available right now. Please try again later." },
          quota ? 429 : 503,
          cors
        );
      }
    }

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        ...cors
      }
    });
  }
};
