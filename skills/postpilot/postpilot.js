#!/usr/bin/env node
"use strict";

/**
 * postpilot.js — minimal, write-only PostPilot CLI (PostPilot inbound API v1).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar. PostPilot's only credential is a connection
 * token embedded in the URL (https://api.postpilot.com/v1/<token>/<endpoint>),
 * so this script always sends the LITERAL placeholder segment `connection_id`
 * and the proxy swaps that whole segment for the vaulted token. There is no
 * header to send and this script never sees, accepts or stores the token —
 * do not add token handling here.
 *
 * What the API does (https://help.postpilot.com/knowledge/api-triggered-segments-mailmatch-via-api):
 *   - POST /api_email_contact      {email, fullname?, custom_1..3?}   → MailMatch™ looks up the address
 *   - POST /api_full_contact       {reference_id?, firstname, lastname, email?, line1, line2?, city,
 *                                   state, postal_code, country, custom_1..3?}
 *   - POST /shopify_customer_event {email | customer_id, custom_1..3?}
 *   Each call creates/updates a contact; a PostPilot segment + campaign mails
 *   the card. The API never sends mail directly and has no read endpoint.
 *   The response envelope is undocumented: any 2xx is treated as accepted and
 *   the raw body is printed.
 *
 * Usage: node postpilot.js <command> [--flags]   (see --help)
 */

const fs = require("fs");

const pkg = { name: "marvinos-postpilot", version: "0.1.0" };

const API = "https://api.postpilot.com/v1";
/** Whole path segment mbx-proxy replaces with the vaulted connection token. */
const CONNECTION_ID_PLACEHOLDER = "connection_id";

const ENDPOINTS = {
  "email-contact": "api_email_contact",
  "full-contact": "api_full_contact",
  "shopify-event": "shopify_customer_event",
};
const ENDPOINT_NAMES = new Set(Object.values(ENDPOINTS));

const CUSTOM_FIELDS = ["custom_1", "custom_2", "custom_3"];
const FULL_CONTACT_REQUIRED = ["firstname", "lastname", "line1", "city", "state", "postal_code"];
const FULL_CONTACT_FIELDS = ["reference_id", "firstname", "lastname", "email", "line1", "line2", "city", "state", "postal_code", "country", ...CUSTOM_FIELDS];
const EMAIL_CONTACT_FIELDS = ["email", "fullname", ...CUSTOM_FIELDS];
const SHOPIFY_EVENT_FIELDS = ["email", "customer_id", ...CUSTOM_FIELDS];

const DEFAULT_COUNTRY = "US";
const DEFAULT_BATCH_DELAY_MS = 250;

const HELP = `postpilot — write-only PostPilot direct-mail triggers (auth injected by mbx-proxy)

Usage: node postpilot.js <command> [--flags]

Every command creates or updates ONE contact on the connected PostPilot account.
PostPilot does not mail anything from the API call itself: a segment ("API Contacts
with Email" / "API Contacts with Address" / Shopify "API Shopify customer event
occurred") plus a campaign the user configured in PostPilot picks the contact up and
mails the card. Cards cost money — confirm with the user and prefer --dry-run first.

Commands
  email-contact --email <e> [--fullname "<name>"] [--custom-1 ..] [--custom-2 ..] [--custom-3 ..]
                                  MailMatch™: PostPilot finds the mailing address from the email.
                                  → segment "API Contacts with Email"
  full-contact  --firstname <f> --lastname <l> --line1 <addr> --city <c> --state <s>
                --postal-code <zip> [--country US] [--line2 ..] [--email <e>]
                [--reference-id <id>] [--custom-1 ..] [--custom-2 ..] [--custom-3 ..]
                                  Contact with a full mailing address you already hold.
                                  → segment "API Contacts with Address"
  shopify-event (--email <e> | --customer-id <shopify id>) [--custom-1 ..] [--custom-2 ..] [--custom-3 ..]
                                  Flag an existing Shopify customer (exactly one identifier).
                                  → Shopify segment filtered on "API Shopify customer event occurred"
  batch <endpoint> --file <path.json|.ndjson> [--delay-ms 250] [--continue-on-error]
                                  Send many bodies sequentially: <endpoint> is api_email_contact,
                                  api_full_contact or shopify_customer_event (or the command names
                                  above); the file is a JSON array of bodies or NDJSON (one body per
                                  line). Prints a per-row result summary. Workflow entry point.

Raw passthrough (any single command)
  --body '<json>'                 Send this JSON object as the body (merged under explicit flags)
  --body-file <path>              Same, read from a file

Flags
  --dry-run                       Print the request (method, URL, headers, body) and exit 0 without
                                  sending — use it to show the user what will happen
  --json                          Print the raw response body (default prints {ok, status, body})
  --compact                       Single-line JSON output
  --custom-1/2/3                  PostPilot custom fields: card personalisation (merge fields) and
                                  segmentation inside PostPilot

Exit codes
  0 accepted (2xx) · 1 PostPilot/API error · 2 usage error · 3 network error ·
  4 not connected (proxy 407 missing_secret / 400 missing_path_param, or PostPilot 401/403/404
    on the token — connect the token on the PostPilot App page in MarvinOS) · 6 rate limited (429)
  batch: 0 when every row was accepted, 1 when any row failed (see summary)

Examples
  node postpilot.js email-contact --email jane@example.com --fullname "Jane Doe" --custom-1 WELCOME10 --dry-run
  node postpilot.js full-contact --firstname Jane --lastname Doe --line1 "1 Main St" --city Denver --state CO --postal-code 80202
  node postpilot.js shopify-event --customer-id 6543210987 --custom-1 "Winback"
  node postpilot.js batch api_email_contact --file ./contacts.ndjson --continue-on-error
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["dry-run", "json", "compact", "continue-on-error", "help", "h"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      flags[key] = m[2];
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      flags[key] = argv[++i];
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 2;
  }
}

function fail(msg, code = 2) {
  process.stderr.write(`postpilot: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`postpilot: ${msg}\n`);
}

/** Flag value → trimmed string, or undefined when absent / given without a value. */
function str(v) {
  if (v === undefined || v === true) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Resolve a batch/command endpoint name to the PostPilot endpoint segment, or null. */
function resolveEndpoint(name) {
  if (!name) return null;
  const n = String(name).trim();
  if (ENDPOINT_NAMES.has(n)) return n;
  if (ENDPOINTS[n]) return ENDPOINTS[n];
  return null;
}

/** The URL the CLI sends: the literal `connection_id` segment is the proxy's placeholder. */
function endpointUrl(endpoint) {
  const ep = resolveEndpoint(endpoint);
  if (!ep) throw new UsageError(`unknown endpoint "${endpoint}" (api_email_contact | api_full_contact | shopify_customer_event)`);
  return `${API}/${CONNECTION_ID_PLACEHOLDER}/${ep}`;
}

function parseJsonObject(text, label) {
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${label}: invalid JSON (${e.message})`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${label}: must be a JSON object`);
  return v;
}

/** `--body` / `--body-file` → object (or {} when neither is given). */
function rawBodyFromFlags(flags, readFile = (p) => fs.readFileSync(p, "utf8")) {
  if (flags.body !== undefined && flags["body-file"] !== undefined) throw new UsageError("use either --body or --body-file, not both");
  if (flags.body !== undefined) {
    if (flags.body === true) throw new UsageError("--body needs a JSON string");
    return parseJsonObject(String(flags.body), "--body");
  }
  if (flags["body-file"] !== undefined) {
    if (flags["body-file"] === true) throw new UsageError("--body-file needs a path");
    let text;
    try {
      text = readFile(String(flags["body-file"]));
    } catch (e) {
      throw new UsageError(`--body-file: cannot read ${flags["body-file"]} (${e.message})`);
    }
    return parseJsonObject(text, "--body-file");
  }
  return {};
}

/** Pick the custom_1..3 flags (--custom-1 / --custom_1) into an object. */
function customFields(flags) {
  const out = {};
  for (const f of CUSTOM_FIELDS) {
    const v = str(flags[f.replace("_", "-")]) ?? str(flags[f]);
    if (v !== undefined) out[f] = v;
  }
  return out;
}

/** Drop undefined / null / "" values; keep everything else verbatim. */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return out;
}

function isEmail(s) {
  return typeof s === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/**
 * Build the api_email_contact body. `base` is a raw body (from --body) that
 * explicit flags override.
 */
function buildEmailContact(flags, base = {}) {
  const body = compact({
    ...base,
    email: str(flags.email) ?? base.email,
    fullname: str(flags.fullname) ?? base.fullname,
    ...customFields(flags),
  });
  return validateEmailContact(body);
}

function validateEmailContact(body) {
  if (!body.email) throw new UsageError("email-contact: --email is required");
  if (!isEmail(body.email)) throw new UsageError(`email-contact: "${body.email}" does not look like an email address`);
  return body;
}

/** Build the api_full_contact body (country defaults to US). */
function buildFullContact(flags, base = {}) {
  const body = compact({
    ...base,
    reference_id: str(flags["reference-id"]) ?? str(flags.reference_id) ?? base.reference_id,
    firstname: str(flags.firstname) ?? base.firstname,
    lastname: str(flags.lastname) ?? base.lastname,
    email: str(flags.email) ?? base.email,
    line1: str(flags.line1) ?? base.line1,
    line2: str(flags.line2) ?? base.line2,
    city: str(flags.city) ?? base.city,
    state: str(flags.state) ?? base.state,
    postal_code: str(flags["postal-code"]) ?? str(flags.postal_code) ?? str(flags.zip) ?? base.postal_code,
    country: str(flags.country) ?? base.country ?? DEFAULT_COUNTRY,
    ...customFields(flags),
  });
  return validateFullContact(body);
}

function validateFullContact(body) {
  const missing = FULL_CONTACT_REQUIRED.filter((f) => !body[f]);
  if (missing.length) {
    throw new UsageError(`full-contact: missing required field(s) ${missing.join(", ")} (flags: ${missing.map((f) => "--" + f.replace("_", "-")).join(", ")})`);
  }
  if (body.email !== undefined && !isEmail(body.email)) throw new UsageError(`full-contact: "${body.email}" does not look like an email address`);
  return body;
}

/** Build the shopify_customer_event body (exactly one of email / customer_id). */
function buildShopifyEvent(flags, base = {}) {
  const body = compact({
    ...base,
    email: str(flags.email) ?? base.email,
    customer_id: str(flags["customer-id"]) ?? str(flags.customer_id) ?? base.customer_id,
    ...customFields(flags),
  });
  return validateShopifyEvent(body);
}

function validateShopifyEvent(body) {
  const hasEmail = body.email !== undefined;
  const hasId = body.customer_id !== undefined;
  if (hasEmail === hasId) throw new UsageError("shopify-event: pass exactly one of --email or --customer-id");
  if (hasEmail && !isEmail(body.email)) throw new UsageError(`shopify-event: "${body.email}" does not look like an email address`);
  if (hasId) body.customer_id = String(body.customer_id);
  return body;
}

const VALIDATORS = {
  api_email_contact: validateEmailContact,
  api_full_contact: (b) => validateFullContact({ country: DEFAULT_COUNTRY, ...compact(b) }),
  shopify_customer_event: validateShopifyEvent,
};

/**
 * Parse a batch file: a JSON array of objects, a JSON object with a `rows` /
 * `contacts` array, or NDJSON (one object per line, blank lines ignored).
 */
function parseBatchText(text, label = "batch file") {
  const trimmed = String(text).trim();
  if (!trimmed) throw new UsageError(`${label}: empty`);
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (e) {
      // Might be NDJSON whose first line is an object — fall through.
      if (!trimmed.startsWith("{")) throw new UsageError(`${label}: invalid JSON (${e.message})`);
      parsed = undefined;
    }
    if (parsed !== undefined) {
      const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed.rows) ? parsed.rows : Array.isArray(parsed.contacts) ? parsed.contacts : null;
      if (rows === null) {
        // A single object is a batch of one.
        if (parsed && typeof parsed === "object") return [parsed];
        throw new UsageError(`${label}: expected a JSON array of bodies, {"rows": [...]}, or NDJSON`);
      }
      rows.forEach((r, i) => {
        if (!r || typeof r !== "object" || Array.isArray(r)) throw new UsageError(`${label}: row ${i + 1} is not an object`);
      });
      return rows;
    }
  }
  const rows = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const v = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      rows.push(v);
    } catch (e) {
      throw new UsageError(`${label}: line ${i + 1} is not a JSON object (${e.message})`);
    }
  }
  return rows;
}

/** The request this CLI will send, for --dry-run output and tests. */
function describeRequest(endpoint, body) {
  return {
    method: "POST",
    url: endpointUrl(endpoint),
    headers: baseHeaders(),
    body,
    note: `the "${CONNECTION_ID_PLACEHOLDER}" path segment is replaced with the vaulted PostPilot connection token by mbx-proxy; nothing is sent in dry-run mode`,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

/**
 * POST one body. Resolves to {ok, status, body, proxyHint?} — never throws for
 * HTTP errors; throws {code: 3} on network failure. `fetchImpl` is injectable
 * for tests.
 */
async function send(endpoint, body, { fetchImpl = fetch } = {}) {
  const url = endpointUrl(endpoint);
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers: baseHeaders(), body: JSON.stringify(body) });
  } catch (e) {
    const err = new Error(`network error calling ${url}: ${e.message}`);
    err.code = 3;
    throw err;
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  const hint = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-marvinos-proxy-hint") : null;
  return { ok: res.ok, status: res.status, url, body: data, ...(hint ? { proxyHint: hint } : {}) };
}

/** Map a failed result to an exit code + agent-facing note. */
function classifyFailure(result) {
  const errCode = result.body && typeof result.body === "object" ? result.body.errorCode : undefined;
  if (result.status === 407 || errCode === "missing_secret" || errCode === "missing_path_param") {
    return { code: 4, note: "no PostPilot connection token is connected. Ask the user to connect it on the PostPilot App page in MarvinOS (PostPilot → Integrations → API Connection → Manage → Developer Access). Never ask for the token in chat." };
  }
  if (result.status === 401 || result.status === 403 || result.status === 404) {
    return { code: 4, note: `PostPilot answered ${result.status} — the connection token was probably regenerated, revoked or mistyped (the token is the URL, so a bad token looks like a missing endpoint). Ask the user to reconnect it on the PostPilot App page.` };
  }
  if (result.status === 429) {
    return { code: 6, note: "429 — PostPilot is throttling this client. Wait (2s, 5s, 15s backoff) before retrying; increase --delay-ms for batches." };
  }
  return { code: 1, note: `PostPilot rejected the request (HTTP ${result.status}).` };
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function runSingle(endpoint, body, flags) {
  if (flags["dry-run"]) {
    print({ dryRun: true, ...describeRequest(endpoint, body) }, flags);
    return;
  }
  const result = await send(endpoint, body);
  if (!result.ok) {
    process.stderr.write(JSON.stringify(result, null, 2) + "\n");
    const { code, note: msg } = classifyFailure(result);
    note(msg);
    process.exit(code);
  }
  print(flags.json ? result.body : { ok: true, status: result.status, endpoint: resolveEndpoint(endpoint), sent: body, body: result.body }, flags);
}

async function cmdEmailContact(_positional, flags) {
  const body = buildEmailContact(flags, rawBodyFromFlags(flags));
  await runSingle("api_email_contact", body, flags);
}

async function cmdFullContact(_positional, flags) {
  const body = buildFullContact(flags, rawBodyFromFlags(flags));
  await runSingle("api_full_contact", body, flags);
}

async function cmdShopifyEvent(_positional, flags) {
  const body = buildShopifyEvent(flags, rawBodyFromFlags(flags));
  await runSingle("shopify_customer_event", body, flags);
}

async function cmdBatch(positional, flags) {
  const endpoint = resolveEndpoint(positional[1]);
  if (!endpoint) throw new UsageError(`batch: first argument must be the endpoint (api_email_contact | api_full_contact | shopify_customer_event), got "${positional[1] || ""}"`);
  const file = str(flags.file);
  if (!file) throw new UsageError("batch: --file <path.json|.ndjson> is required");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new UsageError(`batch: cannot read ${file} (${e.message})`);
  }
  const rows = parseBatchText(text, file);
  if (!rows.length) throw new UsageError(`batch: ${file} contains no rows`);
  const delayMs = flags["delay-ms"] !== undefined ? Number(flags["delay-ms"]) : DEFAULT_BATCH_DELAY_MS;
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new UsageError("batch: --delay-ms must be a non-negative number");
  const continueOnError = Boolean(flags["continue-on-error"]);
  const validate = VALIDATORS[endpoint];

  // Validate every row up front so a typo in row 40 doesn't mail rows 1–39.
  const bodies = [];
  const invalid = [];
  rows.forEach((row, i) => {
    try {
      bodies.push(validate({ ...row }));
    } catch (e) {
      invalid.push({ row: i + 1, error: e.message });
      bodies.push(null);
    }
  });
  if (invalid.length && !continueOnError) {
    throw new UsageError(`batch: ${invalid.length} invalid row(s) — fix them or pass --continue-on-error to skip them:\n` + invalid.map((x) => `  row ${x.row}: ${x.error}`).join("\n"));
  }

  if (flags["dry-run"]) {
    print({ dryRun: true, endpoint, file, rows: rows.length, valid: bodies.filter(Boolean).length, invalid, requests: bodies.filter(Boolean).map((b) => describeRequest(endpoint, b)) }, flags);
    return;
  }

  const results = [];
  let accepted = 0;
  let failed = 0;
  let skipped = 0;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) {
      skipped++;
      results.push({ row: i + 1, status: "skipped", error: invalid.find((x) => x.row === i + 1).error });
      continue;
    }
    let result;
    try {
      result = await send(endpoint, body);
    } catch (e) {
      failed++;
      results.push({ row: i + 1, status: "network_error", error: e.message, sent: body });
      if (!continueOnError) break;
      continue;
    }
    if (result.ok) {
      accepted++;
      results.push({ row: i + 1, status: "accepted", httpStatus: result.status, sent: body, body: result.body });
    } else {
      failed++;
      const cls = classifyFailure(result);
      results.push({ row: i + 1, status: "failed", httpStatus: result.status, sent: body, body: result.body, ...(result.proxyHint ? { proxyHint: result.proxyHint } : {}), hint: cls.note });
      // Not connected / throttled: every following row would fail the same way.
      if (cls.code === 4 || cls.code === 6 || !continueOnError) {
        note(cls.note);
        break;
      }
    }
    if (i < bodies.length - 1 && delayMs > 0) await sleep(delayMs);
  }
  const notSent = bodies.length - accepted - failed - skipped;
  print({ endpoint, file, rows: rows.length, accepted, failed, skipped, notSent, results }, flags);
  if (failed > 0 || skipped > 0 || notSent > 0) process.exit(1);
}

const COMMANDS = {
  "email-contact": cmdEmailContact,
  "full-contact": cmdFullContact,
  "shopify-event": cmdShopifyEvent,
  batch: cmdBatch,
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  if (!cmd || flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  const fn = COMMANDS[cmd];
  if (!fn) fail(`unknown command "${cmd}" (see --help)`);
  await fn(positional, flags);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    if (e && e.code === 2) fail(e.message, 2);
    if (e && e.code === 3) fail(e.message, 3);
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  API,
  CONNECTION_ID_PLACEHOLDER,
  ENDPOINTS,
  CUSTOM_FIELDS,
  FULL_CONTACT_REQUIRED,
  FULL_CONTACT_FIELDS,
  EMAIL_CONTACT_FIELDS,
  SHOPIFY_EVENT_FIELDS,
  DEFAULT_COUNTRY,
  UsageError,
  parseArgs,
  resolveEndpoint,
  endpointUrl,
  rawBodyFromFlags,
  customFields,
  compact,
  isEmail,
  buildEmailContact,
  buildFullContact,
  buildShopifyEvent,
  validateEmailContact,
  validateFullContact,
  validateShopifyEvent,
  parseBatchText,
  describeRequest,
  baseHeaders,
  send,
  classifyFailure,
};
