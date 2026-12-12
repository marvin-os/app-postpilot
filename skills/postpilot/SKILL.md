---
name: postpilot
description: "PostPilot direct mail — WRITE-ONLY triggers that push a contact into PostPilot so a campaign mails them a postcard: by email (MailMatch™ finds the mailing address), by full mailing address, or as a Shopify customer event, each with up to three custom fields for personalisation. Use when the user or a workflow wants to send / trigger a PostPilot postcard, mail a customer, run a winback / abandoned-cart / thank-you card, or push a list of contacts to PostPilot. Cannot read, list or confirm anything in PostPilot. Auth is injected by the proxy — no token handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "📬",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> PostPilot connection: the vaulted `postpilot-connection-token`. PostPilot's
> only credential is a token **embedded in the URL**
> (`https://api.postpilot.com/v1/<token>/<endpoint>`), so `postpilot.js`
> always sends the literal placeholder segment `connection_id` — the same idea
> as the `proxy-internal` sentinel header in other skills — and the proxy
> swaps that whole segment for the real token on outbound HTTPS to
> `api.postpilot.com`. The token never reaches the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their token or their PostPilot API URL into
>   chat, and never put a token in a URL, env var or file yourself — just run
>   the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   (`errorCode: "missing_secret"`, with a `remedy` carrying the Connect link)
>   or HTTP **400** `errorCode: "missing_path_param"` — either means the token
>   is not connected. The CLI exits 4 for both. The token lives in the
>   PostPilot app → Integrations → API Connection → Manage → Developer Access;
>   the user pastes only the segment after `/v1/` on the **PostPilot App
>   page** in MarvinOS (Connect). `postpilot.js` prints the
>   `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - PostPilot answering 401/403/404 means the token was regenerated or
>   mistyped (a bad token looks like a missing endpoint, because the token is
>   the URL) — reconnect on the App page, do not retry.
> - There is **no test call**: the API has no GET endpoint, so the only way to
>   find out whether the connection works is to create a real contact. Use
>   `--dry-run` to show what would be sent and only send when the user has
>   confirmed.

# postpilot

Write-only PostPilot triggers from the sandbox. The CLI is dependency-free and
runs with `node` from this skill's directory (the `dir:` that
`marvin-caps skills` prints for `postpilot`):

```bash
node postpilot.js <command> [--flags]
node postpilot.js --help
```

## What this skill is (and is not)

PostPilot's public API is **inbound-only**. Each command creates or updates
one *contact record* on the PostPilot account. It does **not** mail anything
by itself: inside PostPilot the user must have

1. an **API segment** that picks the contact up —
   *"API Contacts with Email"* (for `email-contact`),
   *"API Contacts with Address"* (for `full-contact`), or a Shopify customer
   segment whose filter is *"API Shopify customer event occurred"* (for
   `shopify-event`); and
2. a **campaign** targeting that segment, which prints and mails the card.

Marvin can confirm that PostPilot *accepted* the contact (HTTP 2xx) and
nothing more: it cannot see whether a card was printed, mailed or delivered,
cannot list contacts, segments or campaigns, and cannot cancel a send. If the
user asks "did the postcard go out?", say so and point them to PostPilot's
campaign reporting.

**Mail costs money.** Every accepted contact that matches a live campaign is
a physical card the user pays for. Before sending for real:

- make sure the user actually wants a card mailed (not just "add them to a
  list"), and that the matching segment + campaign exist in PostPilot;
- run the command with `--dry-run` first and show the body you will send;
- for batches, state the row count and get an explicit go-ahead;
- never re-send the same contact "to be safe" — PostPilot de-duplicates
  contacts on its side, but a re-triggered event can mail a second card.

## When to use which endpoint

| Command | PostPilot endpoint | Use when | Body |
|---|---|---|---|
| `email-contact` | `api_email_contact` (MailMatch™) | you only know the email — PostPilot looks up the mailing address | `email` (required), `fullname`, `custom_1..3` |
| `full-contact` | `api_full_contact` | you already hold a verified postal address (order, CRM record) | `firstname`, `lastname`, `line1`, `city`, `state`, `postal_code` (required), `country` (default `US`), `line2`, `email`, `reference_id`, `custom_1..3` |
| `shopify-event` | `shopify_customer_event` | the store is a Shopify store connected to PostPilot and the customer already exists there | exactly one of `email` / `customer_id` (Shopify customer id), `custom_1..3` |

`custom_1`, `custom_2`, `custom_3` are free-text fields PostPilot exposes as
merge fields on the card (e.g. a discount code, a product name, a first name)
and as segment filters. Agree the meaning of each slot with the user — it
must match what the PostPilot campaign template expects.

`reference_id` (full-contact only) is the user's own identifier for the
contact (order id, CRM id) so they can reconcile in PostPilot.

## Commands

```bash
# MailMatch™ — PostPilot finds the address from the email
node postpilot.js email-contact --email jane@example.com --fullname "Jane Doe" \
    --custom-1 WELCOME10 --custom-2 "Blue Widget" --dry-run
node postpilot.js email-contact --email jane@example.com --fullname "Jane Doe" --custom-1 WELCOME10

# Full mailing address you already hold
node postpilot.js full-contact --firstname Jane --lastname Doe --line1 "1 Main St" --line2 "Apt 4" \
    --city Denver --state CO --postal-code 80202 --country US --email jane@example.com \
    --reference-id ORDER-1234 --custom-1 "Thank you!"

# Shopify customer event (exactly one identifier)
node postpilot.js shopify-event --customer-id 6543210987 --custom-1 Winback
node postpilot.js shopify-event --email jane@example.com

# Raw passthrough — send a body you built elsewhere (flags still override keys)
node postpilot.js email-contact --body '{"email":"jane@example.com","custom_1":"X"}'
node postpilot.js full-contact --body-file ./contact.json

# Batch — JSON array or NDJSON of bodies, sent one at a time
node postpilot.js batch api_email_contact --file ./contacts.ndjson --dry-run
node postpilot.js batch api_email_contact --file ./contacts.ndjson --delay-ms 250 --continue-on-error
node postpilot.js batch api_full_contact --file ./addresses.json
```

Flags: `--dry-run` prints the exact request (method, URL with the
`connection_id` placeholder, headers, body) and exits 0 without sending —
always do this first. `--json` prints only PostPilot's raw response body;
the default output is `{ok, status, endpoint, sent, body}`. `--compact` for
single-line JSON. `--custom-1/2/3` map to `custom_1..3`.

`batch <endpoint> --file <path>`: the file is a JSON array of bodies,
`{"rows": [...]}`, or NDJSON (one body per line). Every row is validated
**before** anything is sent (a typo in row 40 must not mail rows 1–39);
`--continue-on-error` skips invalid rows and keeps going after a PostPilot
error, otherwise the batch stops at the first problem. A "not connected" or
429 answer always stops the batch. Output is a per-row summary
(`accepted` / `failed` / `skipped` / `notSent`) and exit code 1 if any row
was not accepted.

Exit codes: `0` accepted · `1` PostPilot/API error · `2` usage · `3` network ·
`4` not connected (407 / 400 missing_path_param, or 401/403/404 on the token →
Connect on the App page) · `6` rate limited.

## Response handling

PostPilot does not document the response envelope. The CLI treats **any 2xx
as "contact accepted"** and prints the raw body under `body` — report it to
the user verbatim rather than interpreting fields that may not exist. A
non-2xx is printed to stderr with the status and body.

## Workflow usage

This skill is designed to be a step in `workflows`: a workflow computes who
should get a card (e.g. "customers whose last order is 90 days old and who
have not ordered since"), writes the bodies to a file, and calls

```bash
node /path/to/skills/postpilot/postpilot.js batch api_email_contact --file ./winback.ndjson --compact
```

Patterns:

- Build the NDJSON from the upstream data in the workflow; keep one line per
  contact with only the documented keys (`email`, `fullname`, `custom_1..3`
  for MailMatch; the address keys for `api_full_contact`).
- Put the personalisation the PostPilot template expects into `custom_1..3`
  (code, product, name) — nothing else about the contact reaches the card.
- Check the exit code and the `failed` / `skipped` counts; log the summary.
- A scheduled workflow should de-duplicate on its side (track who was already
  pushed) — PostPilot's API has no "already sent" query.
- Keep `--delay-ms` ≥ 250 for large lists; back off on exit 6.

## Notes

- The URL the CLI sends is literally
  `https://api.postpilot.com/v1/connection_id/<endpoint>`; the proxy swaps the
  `connection_id` segment for the vaulted token. If you ever see that literal
  URL reach PostPilot (404 with the placeholder), the route is not provisioned
  — the app depends on core support for `apiKey` auth `in: "path"`.
- One token covers the whole PostPilot account, so the connection is normally
  shared org-wide; check whether a teammate already connected it before
  asking for a new one.
- Regenerating the token in PostPilot invalidates all three endpoints at once;
  the user must reconnect on the App page afterwards.
- `country` is sent as given (`US` by default); PostPilot mails to the
  countries its account supports — do not assume international delivery.
- Output is JSON so workflows can parse it.
