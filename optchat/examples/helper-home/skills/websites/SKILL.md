---
name: websites
description: Make, change and publish websites and small web apps, live on the internet, with Cloudflare Workers and wrangler. Use for any site or page the user wants to create or update.
---

# Websites on Cloudflare Workers

Every site is a Cloudflare Worker that serves the site's files, and can also have code for things like forms or AI
features. Changes go live as soon as you publish them. Always give the user the link.

## Access

wrangler reads `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` when the token can see several accounts) from
`.env`. If the token is missing, ask the user for one. Walk them through it:

1. Sign up or log in at https://dash.cloudflare.com (it's free).
2. Click the person icon at the top right, then "My Profile", then "API Tokens" on the left.
3. Click "Create Token", then "Use template" next to "Edit Cloudflare Workers".
4. Under "Account Resources" pick their account, and under "Zone Resources" pick "All zones". Then click
   "Continue to summary" and "Create Token".
5. Copy the token and paste it into the chat.

Then run `wrangler whoami` to check it works. Save the account id it shows as `CLOUDFLARE_ACCOUNT_ID`.

## A new site

```bash
mkdir -p projects/<name>/public && cd projects/<name> && git init -q
```

`wrangler.jsonc`, with today's date as the compatibility date:

```jsonc
{
  "name": "<name>",                 // part of the link: <name>.<their-subdomain>.workers.dev
  "compatibility_date": "YYYY-MM-DD",
  "main": "src/index.js",
  "assets": { "directory": "./public", "binding": "ASSETS" }
}
```

`src/index.js` handles the site's own code under `/api/` and serves the files for everything else:

```js
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
};
```

Put the pages, styles, scripts and images in `public/` (`public/index.html` is the home page). Make them look good
on a phone as well as on a computer.

## Publishing

```bash
cd projects/<name> && git add -A && git commit -qm "<what changed>" && wrangler deploy
```

The output ends with the live link. Open it with `curl -sS <link> | head` to check it works before telling the
user. The first publish on a new account can fail because the account has no workers.dev subdomain yet. If so,
pick one for them with
`curl -sS -X PUT "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' -d '{"subdomain":"<short-name>"}'`
and publish again.

## When something is wrong

- `timeout 60 wrangler tail --format pretty` shows live errors while you load the page in another command.
- To undo a change: `git revert --no-edit HEAD && wrangler deploy`. To go back to the previous live version right
  away: `wrangler rollback`.
- Secrets the site needs (API keys) are set with `printf '%s' "$NAME" | wrangler secret put NAME`. They are read
  in code as `env.NAME`. Never put a key in a file under `public/` or in git.

## Their own domain

If they want a name like `example.com`, the domain has to be on their Cloudflare account first. Walk them through
buying it or moving it there in the dashboard, then add `"routes": [{ "pattern": "example.com", "custom_domain": true }]`
to `wrangler.jsonc` and publish.
