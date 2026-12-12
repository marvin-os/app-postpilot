"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const CLI = path.join(__dirname, "..", "skills", "postpilot", "postpilot.js");
const pp = require(CLI);

function run(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", HTTPS_PROXY: "", HTTP_PROXY: "" }, ...opts });
}

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

test("parseArgs: positional, --flag value, --flag=value, boolean flags, trailing --", () => {
  const { positional, flags } = pp.parseArgs(["email-contact", "--email", "a@b.co", "--custom-1=X", "--dry-run", "--json", "--", "--not-a-flag"]);
  assert.deepEqual(positional, ["email-contact", "--not-a-flag"]);
  assert.equal(flags.email, "a@b.co");
  assert.equal(flags["custom-1"], "X");
  assert.equal(flags["dry-run"], true);
  assert.equal(flags.json, true);
});

test("parseArgs: a value flag given last without a value becomes true (caught as missing later)", () => {
  const { flags } = pp.parseArgs(["shopify-event", "--email"]);
  assert.equal(flags.email, true);
  assert.throws(() => pp.buildShopifyEvent(flags), /exactly one of --email or --customer-id/);
});

// ---------------------------------------------------------------------------
// URL / endpoint resolution — the literal placeholder segment is the sentinel
// ---------------------------------------------------------------------------

test("endpointUrl: literal connection_id segment, both endpoint and command names resolve", () => {
  assert.equal(pp.endpointUrl("api_email_contact"), "https://api.postpilot.com/v1/connection_id/api_email_contact");
  assert.equal(pp.endpointUrl("full-contact"), "https://api.postpilot.com/v1/connection_id/api_full_contact");
  assert.equal(pp.endpointUrl("shopify-event"), "https://api.postpilot.com/v1/connection_id/shopify_customer_event");
  assert.equal(pp.resolveEndpoint("nope"), null);
  assert.throws(() => pp.endpointUrl("nope"), /unknown endpoint/);
  assert.equal(pp.CONNECTION_ID_PLACEHOLDER, "connection_id");
});

test("baseHeaders: JSON + descriptive User-Agent, no credential header of any kind", () => {
  const h = pp.baseHeaders();
  assert.equal(h["Content-Type"], "application/json");
  assert.match(h["User-Agent"], /^marvinos-postpilot\/\d+\.\d+\.\d+$/);
  for (const k of Object.keys(h)) assert.ok(!/auth|key|token/i.test(k), `unexpected credential-looking header ${k}`);
});

// ---------------------------------------------------------------------------
// body building + validation
// ---------------------------------------------------------------------------

test("buildEmailContact: email required + validated; fullname and custom fields optional; empties dropped", () => {
  const body = pp.buildEmailContact({ email: "jane@example.com", fullname: "Jane Doe", "custom-1": "WELCOME10", "custom-3": "" });
  assert.deepEqual(body, { email: "jane@example.com", fullname: "Jane Doe", custom_1: "WELCOME10" });
  assert.throws(() => pp.buildEmailContact({}), /--email is required/);
  assert.throws(() => pp.buildEmailContact({ email: "not-an-email" }), /does not look like an email/);
});

test("buildEmailContact: --body base is merged and explicit flags win", () => {
  const body = pp.buildEmailContact({ "custom-1": "FLAG" }, { email: "a@b.co", custom_1: "BODY", custom_2: "KEEP" });
  assert.deepEqual(body, { email: "a@b.co", custom_1: "FLAG", custom_2: "KEEP" });
});

test("buildFullContact: required address fields enforced, country defaults to US, aliases accepted", () => {
  const body = pp.buildFullContact({ firstname: "Jane", lastname: "Doe", line1: "1 Main St", city: "Denver", state: "CO", "postal-code": "80202", "reference-id": "ORDER-1", "custom-2": "Blue" });
  assert.deepEqual(body, { reference_id: "ORDER-1", firstname: "Jane", lastname: "Doe", line1: "1 Main St", city: "Denver", state: "CO", postal_code: "80202", country: "US", custom_2: "Blue" });
  assert.equal(pp.buildFullContact({ firstname: "J", lastname: "D", line1: "x", city: "c", state: "s", zip: "1", country: "CA" }).country, "CA");
  assert.throws(() => pp.buildFullContact({ firstname: "Jane" }), /missing required field\(s\) lastname, line1, city, state, postal_code/);
  assert.throws(() => pp.buildFullContact({ firstname: "J", lastname: "D", line1: "x", city: "c", state: "s", "postal-code": "1", email: "bad" }), /does not look like an email/);
});

test("buildShopifyEvent: exactly one of email / customer_id; customer_id stringified", () => {
  assert.deepEqual(pp.buildShopifyEvent({ "customer-id": "6543210987", "custom-1": "Winback" }), { customer_id: "6543210987", custom_1: "Winback" });
  assert.deepEqual(pp.buildShopifyEvent({ email: "a@b.co" }), { email: "a@b.co" });
  assert.throws(() => pp.buildShopifyEvent({}), /exactly one of/);
  assert.throws(() => pp.buildShopifyEvent({ email: "a@b.co", "customer-id": "1" }), /exactly one of/);
  assert.throws(() => pp.buildShopifyEvent({ email: "nope" }), /does not look like an email/);
  assert.deepEqual(pp.validateShopifyEvent({ customer_id: 42 }), { customer_id: "42" });
});

test("rawBodyFromFlags: --body / --body-file parse objects, reject arrays, both at once, and bad JSON", () => {
  assert.deepEqual(pp.rawBodyFromFlags({}), {});
  assert.deepEqual(pp.rawBodyFromFlags({ body: '{"email":"a@b.co"}' }), { email: "a@b.co" });
  assert.deepEqual(pp.rawBodyFromFlags({ "body-file": "x.json" }, () => '{"email":"c@d.co"}'), { email: "c@d.co" });
  assert.throws(() => pp.rawBodyFromFlags({ body: "[1]" }), /must be a JSON object/);
  assert.throws(() => pp.rawBodyFromFlags({ body: "{", }), /invalid JSON/);
  assert.throws(() => pp.rawBodyFromFlags({ body: "{}", "body-file": "x" }), /either --body or --body-file/);
  assert.throws(() => pp.rawBodyFromFlags({ "body-file": "missing" }, () => { throw new Error("ENOENT"); }), /cannot read/);
});

// ---------------------------------------------------------------------------
// batch file parsing
// ---------------------------------------------------------------------------

test("parseBatchText: JSON array, {rows}, {contacts}, single object, NDJSON with blank lines", () => {
  assert.deepEqual(pp.parseBatchText('[{"email":"a@b.co"},{"email":"c@d.co"}]'), [{ email: "a@b.co" }, { email: "c@d.co" }]);
  assert.deepEqual(pp.parseBatchText('{"rows":[{"email":"a@b.co"}]}'), [{ email: "a@b.co" }]);
  assert.deepEqual(pp.parseBatchText('{"contacts":[{"email":"a@b.co"}]}'), [{ email: "a@b.co" }]);
  assert.deepEqual(pp.parseBatchText('{"email":"solo@b.co"}'), [{ email: "solo@b.co" }]);
  assert.deepEqual(pp.parseBatchText('{"email":"a@b.co"}\n\n{"email":"c@d.co"}\r\n'), [{ email: "a@b.co" }, { email: "c@d.co" }]);
});

test("parseBatchText: rejects empty input, non-object rows and broken lines", () => {
  assert.throws(() => pp.parseBatchText("   "), /empty/);
  assert.throws(() => pp.parseBatchText("[1, 2]"), /row 1 is not an object/);
  assert.throws(() => pp.parseBatchText('{"email":"a@b.co"}\nnot json'), /line 2 is not a JSON object/);
  assert.throws(() => pp.parseBatchText("[oops"), /invalid JSON/);
});

// ---------------------------------------------------------------------------
// send() — injectable fetch; never throws for HTTP errors
// ---------------------------------------------------------------------------

function fakeRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("send: posts JSON to the placeholder URL and returns the raw body on 2xx (envelope is undocumented)", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return fakeRes(200, { status: "ok", anything: 1 });
  };
  const r = await pp.send("api_email_contact", { email: "a@b.co" }, { fetchImpl });
  assert.equal(calls[0].url, "https://api.postpilot.com/v1/connection_id/api_email_contact");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, '{"email":"a@b.co"}');
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(r, { ok: true, status: 200, url: calls[0].url, body: { status: "ok", anything: 1 } });
});

test("send: non-JSON bodies are wrapped as {raw}, proxy hint surfaces, network errors throw code 3", async () => {
  const r = await pp.send("api_full_contact", {}, { fetchImpl: async () => fakeRes(502, "<html>bad gateway</html>", { "x-marvinos-proxy-hint": "hint!" }) });
  assert.equal(r.ok, false);
  assert.deepEqual(r.body, { raw: "<html>bad gateway</html>" });
  assert.equal(r.proxyHint, "hint!");
  await assert.rejects(pp.send("shopify_customer_event", {}, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }), (e) => e.code === 3 && /network error/.test(e.message));
});

test("classifyFailure: 407 / missing_path_param / 401-404 → exit 4, 429 → 6, else 1", () => {
  assert.equal(pp.classifyFailure({ status: 407, body: { errorCode: "missing_secret" } }).code, 4);
  assert.equal(pp.classifyFailure({ status: 400, body: { errorCode: "missing_path_param" } }).code, 4);
  assert.equal(pp.classifyFailure({ status: 404, body: null }).code, 4);
  assert.equal(pp.classifyFailure({ status: 429, body: null }).code, 6);
  assert.equal(pp.classifyFailure({ status: 422, body: { error: "x" } }).code, 1);
  assert.equal(pp.classifyFailure({ status: 400, body: { error: "bad email" } }).code, 1);
});

// ---------------------------------------------------------------------------
// CLI end-to-end: --help, --dry-run, usage errors (no network)
// ---------------------------------------------------------------------------

test("cli: --help exits 0 and documents every command", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const c of ["email-contact", "full-contact", "shopify-event", "batch", "--dry-run", "--body"]) assert.ok(r.stdout.includes(c), `help mentions ${c}`);
});

test("cli: --dry-run prints the request and sends nothing", () => {
  const r = run(["email-contact", "--email", "jane@example.com", "--fullname", "Jane Doe", "--custom-1", "WELCOME10", "--dry-run", "--compact"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.method, "POST");
  assert.equal(out.url, "https://api.postpilot.com/v1/connection_id/api_email_contact");
  assert.deepEqual(out.body, { email: "jane@example.com", fullname: "Jane Doe", custom_1: "WELCOME10" });
  assert.ok(!JSON.stringify(out.headers).match(/proxy-internal|token/i));
});

test("cli: full-contact and shopify-event dry runs build the documented bodies", () => {
  let r = run(["full-contact", "--firstname", "Jane", "--lastname", "Doe", "--line1", "1 Main St", "--city", "Denver", "--state", "CO", "--postal-code", "80202", "--dry-run", "--compact"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).body, { firstname: "Jane", lastname: "Doe", line1: "1 Main St", city: "Denver", state: "CO", postal_code: "80202", country: "US" });
  r = run(["shopify-event", "--customer-id", "6543210987", "--custom-1", "Winback", "--dry-run", "--compact"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).url, "https://api.postpilot.com/v1/connection_id/shopify_customer_event");
  assert.deepEqual(JSON.parse(r.stdout).body, { customer_id: "6543210987", custom_1: "Winback" });
});

test("cli: usage errors exit 2 with a helpful message", () => {
  assert.equal(run(["full-contact", "--firstname", "Jane", "--dry-run"]).status, 2);
  assert.match(run(["shopify-event", "--dry-run"]).stderr, /exactly one of --email or --customer-id/);
  assert.equal(run(["bogus"]).status, 2);
  assert.equal(run(["batch", "api_email_contact"]).status, 2);
  assert.equal(run(["batch", "nope", "--file", "x"]).status, 2);
});

test("cli: batch --dry-run validates every row first; --continue-on-error skips invalid rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-"));
  const file = path.join(dir, "contacts.ndjson");
  fs.writeFileSync(file, '{"email":"a@b.co"}\n{"email":"nope"}\n{"email":"c@d.co","custom_1":"X"}\n');
  let r = run(["batch", "api_email_contact", "--file", file, "--dry-run"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /row 2: .*does not look like an email/);
  r = run(["batch", "email-contact", "--file", file, "--dry-run", "--continue-on-error", "--compact"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.rows, 3);
  assert.equal(out.valid, 2);
  assert.deepEqual(out.invalid.map((x) => x.row), [2]);
  assert.equal(out.requests.length, 2);
  assert.equal(out.requests[1].body.custom_1, "X");

  const arr = path.join(dir, "addresses.json");
  fs.writeFileSync(arr, JSON.stringify([{ firstname: "J", lastname: "D", line1: "1 St", city: "C", state: "S", postal_code: "1" }]));
  r = run(["batch", "api_full_contact", "--file", arr, "--dry-run", "--compact"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).requests[0].body.country, "US");
});
