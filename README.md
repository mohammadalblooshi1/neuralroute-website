# NeuralRoute

Intelligent multi-model AI routing platform: every query is classified, complexity-scored and routed to the best available AI model (31 models from 11 providers, plus local Ollama models).

Live site: https://mohammadalblooshi1.github.io/neuralroute-website/

## How answers work (no sign-in for visitors)

1. **Free AI gateway (recommended):** a small Cloudflare Worker (`cloudflare-worker/worker.js`) answers with free Cloudflare Workers AI models. Visitors need no account or key. Free plan: a daily allowance shared by all visitors, reset at midnight UTC, never billed.
2. **Own keys or Ollama:** visitors can still paste their own provider API keys in Settings (gear icon) or run Ollama locally. Those take priority over the gateway.
3. **Offline:** with neither, the app answers from its built-in knowledge base and offline simulator.

## Set up the free AI gateway (one time, about 5 minutes)

1. Create a free account at https://dash.cloudflare.com (no credit card needed).
2. Go to **Workers & Pages → Create → Create Worker** ("Start with Hello World"), name it `neuralroute-gateway`, and click **Deploy**.
3. Click **Edit code**, delete everything, paste the contents of `cloudflare-worker/worker.js`, and click **Deploy**.
4. Open the Worker's **Settings → Bindings → Add binding → Workers AI**, set the variable name to `AI`, and save.
5. Open `https://neuralroute-gateway.<your-subdomain>.workers.dev/health`. It should show `"ok":true,"ai":true`.
6. Put that address (without `/health`) in `index.html`: `const NR_GATEWAY_URL='https://neuralroute-gateway.<your-subdomain>.workers.dev';` and push.

Optional, in the Worker's **Settings → Variables and Secrets**:
- `GROQ_API_KEY` (secret): a free Groq key, used as a backup when the Cloudflare allowance runs out.
- `MODELS_GENERAL`, `MODELS_FAST`, `MODELS_CODE`: comma-separated Workers AI model IDs to try in order, if a default model is retired.
- `ALLOWED_ORIGINS`: sites allowed to use the gateway (default `https://mohammadalblooshi1.github.io`).

## Publish with GitHub Pages

Settings → Pages → Deploy from a branch → `main` / `(root)` → Save.
