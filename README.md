# PostPilot App for MarvinOS

Write-only [PostPilot](https://www.postpilot.com) direct-mail triggers via the
`postpilot` skill — a dependency-free Node CLI (`skills/postpilot/postpilot.js`)
over PostPilot's inbound API
([API-triggered segments / MailMatch™](https://help.postpilot.com/knowledge/api-triggered-segments-mailmatch-via-api),
[creating an API connection](https://help.postpilot.com/knowledge/creating-an-api-connection-for-external-use)).

"Essentially a skill that can be used by workflows": no data sync, no reads.

## What it covers

PostPilot's public API is **inbound-only**: three `POST` JSON endpoints under
`https://api.postpilot.com/v1/{connection_id}/`, each of which creates or
updates a contact record. Mail is sent by a PostPilot **segment + campaign**
the user configures in PostPilot, not by the API call.

| Command | Endpoint | Picked up by |
|---|---|---|
| `email-contact` | `api_email_contact` — MailMatch™ looks up the mailing address from the email (`email`, `fullname`, `custom_1..3`) | segment *API Contacts with Email* |
| `full-contact` | `api_full_contact` — full mailing address (`reference_id`, `firstname`, `lastname`, `email`, `line1`, `line2`, `city`, `state`, `postal_code`, `country`, `custom_1..3`) | segment *API Contacts with Address* |
| `shopify-event` | `shopify_customer_event` — exactly one of `email` / `customer_id` + `custom_1..3` | Shopify customer segment filtered on *API Shopify customer event occurred* |
| `batch <endpoint> --file …` | any of the above from a JSON array / NDJSON file, sequential with a small delay, per-row summary | — the workflow entry point |

Every command accepts `--body '<json>'` / `--body-file` for raw passthrough and
`--dry-run` to print the request without sending. The CLI validates required
fields client-side (and every batch row *before* sending anything), treats any
2xx as "accepted" (PostPilot does not document the response envelope — the raw
body is printed), and maps failures to exit codes (`4` = not connected, `6` =
rate limited).

Auth is a single **connection token embedded in the URL**
(`https://api.postpilot.com/v1/<token>/<endpoint>`), vaulted as
`postpilot-connection-token` and shared org-wide by default. The CLI always
sends the literal placeholder segment `connection_id`; `mbx-proxy` swaps that
whole segment for the vaulted token on the wire. The script never handles the
token. Users find it in the PostPilot app → Integrations → API Connection →
Manage → Developer Access and paste only the segment after `/v1/` on the
PostPilot App page in MarvinOS.

> **Depends on a core change.** The route uses `auth: { type: "apiKey",
> in: "path", paramName: "connection_id" }`, which core did not accept before
> [marvin-os/marvin#6679](https://github.com/marvin-os/marvin/pull/6679)
> (`feat(skill-manifest): apiKey auth in: "path" → mbx-proxy path_param rule`).
> Until that PR is merged and deployed, the skill manifest fails schema
> validation in core and no proxy route is provisioned (the literal
> `connection_id` URL would reach PostPilot). mbx-proxy's `path_param`
> execution already exists; only the manifest side was missing.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + API_KEY authentication method
skills/postpilot/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (auth.in: "path") + requiredConnections
└── postpilot.js                           # the CLI
connections/postpilot/
└── marvinos-connection.json               # connection recipe (api_key method, no test call — the API has no GET)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.

The recipe has no `test` block on purpose: PostPilot exposes no read endpoint,
so the only way to probe the token is to create a real contact (which a live
campaign would mail). The recipe schema's `test` is optional.

## GitHub-registered app

Like [`app-tempstick`](https://github.com/marvin-os/app-tempstick) and
[`app-bigquery`](https://github.com/marvin-os/app-bigquery), this repository
lives **outside** the core monorepo and is registered with MarvinOS from
GitHub. It contains no registry envelope — just the normal in-tree layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-postpilot apps/postpilot    # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifest + cross-file consistency (accepts auth.in: "path")
npm test             # node --test — arg parsing, body building, validation, batch parsing, dry-run output, send()
node skills/postpilot/postpilot.js --help
node skills/postpilot/postpilot.js email-contact --email jane@example.com --fullname "Jane Doe" --dry-run
```

## License

MIT — see [LICENSE](LICENSE).
