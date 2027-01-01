---
name: openrouter
description: Add AI features (a chat box, writing help, summaries, image descriptions) to a website or script through OpenRouter, and check its credit and costs.
---

# AI features with OpenRouter

OpenRouter gives one key for many AI models, paid for with prepaid credit. The key is `OPENROUTER_API_KEY` in
`.env`. If it is missing, walk the user through getting one:

1. Sign up or log in at https://openrouter.ai.
2. Add some credit at https://openrouter.ai/settings/credits (a few dollars goes a long way).
3. Create a key at https://openrouter.ai/settings/keys and paste it into the chat.

## In a website

Give the site the key as a secret, and never put it in the page itself:

```bash
cd projects/<name> && printf '%s' "$OPENROUTER_API_KEY" | wrangler secret put OPENROUTER_API_KEY
```

Then add a route in `src/index.js` (see the websites skill) that the page calls:

```js
if (url.pathname === "/api/ai" && request.method === "POST") {
  const { messages } = await request.json();
  const reply = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "<model id>", messages }),
  });
  return new Response(reply.body, { status: reply.status, headers: { "content-type": "application/json" } });
}
```

Keep the instructions for the AI (a system message) in the code, not in the page, so visitors can't change them.
Anyone who can open the site can use this route and spend credit. For a public site, limit what it does, for
example with short answers and a cap on message length.

## Choosing a model

List models and their prices (dollars per token):
`curl -sS https://openrouter.ai/api/v1/models | jq '.data[] | {id, prompt: .pricing.prompt, completion: .pricing.completion}'`.
Pick a cheap, fast model for simple features and a stronger one only where quality matters. Try a model before you
use it:

```bash
curl -sS https://openrouter.ai/api/v1/chat/completions -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H 'content-type: application/json' -d '{"model":"<id>","messages":[{"role":"user","content":"Say hi"}]}' | jq
```

## Credit and problems

- Credit left: `curl -sS https://openrouter.ai/api/v1/credits -H "Authorization: Bearer $OPENROUTER_API_KEY" | jq`.
  When the user asks about costs, answer in dollars.
- 401: the key is wrong or was deleted. Ask for a new one.
- 402: the credit ran out. Tell the user plainly that the AI feature needs more credit, and where to add it.
- 429 or 5xx: the model is busy or down. Retry, or switch to another model.
