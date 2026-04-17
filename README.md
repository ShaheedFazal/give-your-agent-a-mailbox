# cloudflare-email-agent

A single-file Cloudflare Email Worker that gives an AI agent a two-way email address:

- **Inbound:** email sent to your routed address is parsed and POSTed to a webhook URL as JSON.
- **Outbound:** `POST /send` builds a MIME message and delivers it via Cloudflare's native `send_email` binding.
- **Threading:** inbound `Message-ID`s are cached in KV so replies get proper `In-Reply-To` / `References` headers and land in the right email thread.

Designed for single-user setups (agent → your own inbox). Cloudflare Email Routing requires the recipient to be a verified destination address, which makes this perfect for "send only to me" agents and a non-starter for cold outbound to strangers.

## Prerequisites

- A domain on Cloudflare with **Email Routing** enabled
- At least one **verified destination address** (your personal inbox)
- Wrangler: `npm i -g wrangler` (or use `npx wrangler`)

## Setup

```bash
npm install

# 1. Create the KV namespace for thread caching
wrangler kv namespace create THREADS
# → copy the returned id into wrangler.jsonc under kv_namespaces

# 2. Edit wrangler.jsonc:
#    - send_email[0].destination_address   → your verified inbox
#    - vars.AGENT_ADDRESS                  → same verified inbox
#    - vars.FROM_ADDRESS                   → agent@yourdomain.com (must be on a routed domain)

# 3. Set secrets
wrangler secret put WEBHOOK_URL     # where inbound JSON is POSTed
wrangler secret put WEBHOOK_TOKEN   # bearer token sent TO your webhook
wrangler secret put SEND_TOKEN      # bearer token required on POST /send

# 4. Deploy
wrangler deploy

# 5. In the Cloudflare dashboard, route incoming mail for your agent address
#    to this Worker (Email Routing → Routes → Action: Send to Worker).
```

## Usage

### Inbound (Worker → your agent)

For every incoming email, the Worker POSTs to `WEBHOOK_URL`:

```http
POST /inbound
Authorization: Bearer $WEBHOOK_TOKEN
Content-Type: application/json

{
  "messageId": "<abc123@mail.example.com>",
  "from": "alice@example.com",
  "to": "agent@yourdomain.com",
  "subject": "Hi",
  "text": "Plain body",
  "html": "<p>HTML body</p>",
  "date": "2026-04-15T10:00:00.000Z",
  "attachments": [
    { "filename": "foo.pdf", "contentType": "application/pdf", "size": 12345 }
  ]
}
```

Attachment bytes are not included in the payload (size only) — add an R2 upload step in `email()` if you need them.

Non-2xx responses cause the Worker to call `message.setReject()`, which bounces the email back to the sender.

### Outbound (agent → your inbox)

```bash
curl -X POST https://cloudflare-email-agent.<account>.workers.dev/send \
  -H "Authorization: Bearer $SEND_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "subject": "Digest",
    "text": "Your 3pm summary...",
    "in_reply_to": "<abc123@mail.example.com>"
  }'
```

- `subject` required
- At least one of `text` / `html` required
- `in_reply_to` optional; if provided and we've seen that Message-ID before, reply headers are stitched in so the message threads correctly

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in values
wrangler dev                     # local HTTP server
```

Note: `wrangler dev` does not simulate inbound email — test inbound by deploying and sending real mail, or by POSTing to the internal test endpoint Cloudflare exposes in dev mode.

## Why only replies to known Message-IDs thread properly

Cloudflare's `send_email` binding sends through Email Routing, which requires the **recipient** to be verified — hence `destination_address` in `wrangler.jsonc` locks outbound to one inbox. Threading is purely a function of the `In-Reply-To`/`References` headers we set; the KV cache just lets the agent reference a stored Message-ID without carrying full thread context through the webhook round-trip.

## License

MIT
