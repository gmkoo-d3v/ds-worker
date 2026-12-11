import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { authConfig, describeEndpoint, endpointPath, parseEndpoint } from "../../../src/direct-call.mts";

const RUNS_2000 = { numRuns: 2000 };
const RUNS_1000 = { numRuns: 1000 };

const schemeArb = fc.constantFrom("http", "https", "file", "ftp", "gopher", "javascript", "data", "");
const hostArb = fc.constantFrom("localhost", "127.0.0.1", "[::1]", "192.168.50.20", "api.example.com", "");
const portArb = fc.constantFrom("", ":0", ":80", ":443", ":8888", ":65535", ":65536", ":abc", ":-1");
const pathArb = fc.constantFrom("", "/", "/v1", "/v1/", "/a/b/c/", "/api/v2");
const queryArb = fc.constantFrom("", "?x=1", "?api_key=SECRET");
const hashArb = fc.constantFrom("", "#frag", "#a/b");
const ctrlArb = fc.constantFrom("", "\r", "\n", "\0");

const endpointInputArb = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.tuple(schemeArb, hostArb, portArb, pathArb, queryArb, hashArb, ctrlArb).map(
    ([scheme, host, port, path, query, hash, ctrl]) =>
      `${scheme === "" ? "" : `${scheme}://`}${host}${port}${path}${query}${hash}${ctrl}`,
  ),
);

function expectedParseEndpoint(raw: string): { scheme: "http" | "https"; loopback: boolean; port: number } | null {
  if (raw === "" || /[\r\n\0]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "" || url.port === "0") return null;
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return { scheme: url.protocol === "https:" ? "https" : "http", loopback, port };
}

test("property: parseEndpoint accepts only valid http/https URLs without control chars or port 0", () => {
  fc.assert(
    fc.property(endpointInputArb, (raw) => {
      const actual = parseEndpoint(raw);
      const expected = expectedParseEndpoint(raw);
      if (expected === null) {
        assert.equal(actual, null);
      } else {
        assert.notEqual(actual, null);
        assert.equal(actual!.scheme, expected.scheme);
        assert.equal(actual!.loopback, expected.loopback);
        assert.equal(actual!.port, expected.port);
        assert.equal(actual!.url.hash, "");
      }
    }),
    RUNS_2000,
  );
});

const validBaseArb = fc
  .tuple(
    fc.constantFrom("http", "https"),
    fc.constantFrom("localhost", "127.0.0.1", "[::1]", "model.internal", "192.168.50.20"),
    fc.constantFrom("", ":80", ":443", ":8888"),
    fc.array(fc.constantFrom("v1", "openai", "proxy", "api"), { maxLength: 3 }),
    fc.constantFrom("", "/", "//"),
    fc.constantFrom("", "?token=abc", "?x=1&y=2"),
    fc.constantFrom("", "#frag"),
  )
  .map(([scheme, host, port, segs, trail, query, hash]) => {
    const path = segs.length === 0 ? "" : `/${segs.join("/")}`;
    return `${scheme}://${host}${port}${path}${trail}${query}${hash}`;
  });

const suffixArb = fc.constantFrom("models", "/models", "chat/completions", "///v1/models");

test("property: endpointPath preserves origin and search, strips hash, and joins suffix cleanly", () => {
  fc.assert(
    fc.property(validBaseArb, suffixArb, (raw, suffix) => {
      const parsed = parseEndpoint(raw);
      assert.notEqual(parsed, null);
      const joined = endpointPath(parsed!, suffix);
      const out = new URL(joined);
      assert.equal(out.origin, parsed!.url.origin);
      assert.equal(out.search, parsed!.url.search);
      assert.equal(out.hash, "");
      const cleanSuffix = suffix.replace(/^\/+/, "");
      assert.ok(out.pathname.endsWith(`/${cleanSuffix}`));
      assert.ok(!out.pathname.endsWith(`//${cleanSuffix}`));
    }),
    RUNS_1000,
  );
});

test("property: describeEndpoint redacts userinfo, hostname, path, and query", () => {
  const secretArb = fc.tuple(
    fc.constantFrom("http", "https"),
    fc.constantFrom("localhost", "127.0.0.1", "[::1]", "secret.host.internal"),
    fc.constantFrom(":8080", ":8888", ""),
  );
  fc.assert(
    fc.property(secretArb, ([scheme, host, port]) => {
      const raw = `${scheme}://alice:superSecretPass@${host}${port}/private/path?api_key=SECRETKEY123#frag`;
      const parsed = parseEndpoint(raw);
      assert.notEqual(parsed, null);
      const desc = describeEndpoint(parsed!);
      assert.match(desc, /^https? \((loopback|remote), port \d+\)$/);
      assert.equal(desc.includes("alice"), false);
      assert.equal(desc.includes("superSecretPass"), false);
      assert.equal(desc.includes("secret.host.internal"), false);
      assert.equal(desc.includes("private"), false);
      assert.equal(desc.includes("SECRETKEY123"), false);
    }),
    RUNS_1000,
  );
});

test("property: authConfig validates env var names, rejects empty values, and escapes quotes/backslashes", () => {
  const invalidNameArb = fc.constantFrom("0KEY", "1_A", "BAD-NAME", "BAD.NAME", "BAD NAME", "$KEY", "A/B");
  for (const name of fc.sample(invalidNameArb, 20)) {
    assert.equal(authConfig(name), null);
  }
  assert.equal(authConfig(""), "");

  const keyName = "DS_TEST_AUTH_PROP";
  const saved = process.env[keyName];
  try {
    delete process.env[keyName];
    assert.equal(authConfig(keyName), null);

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 32 }).map((s) =>
          s.replace(/[A-Za-z0-9]/g, (c) => c) + fc.sample(fc.constantFrom("a", "\\", '"', " ", "\t", "\r", "\n"), 1)[0]!,
        ),
        fc.string({ maxLength: 24 }),
        (base, tail) => {
          const raw = `${base}${tail}`.replace(/[^\x20-\x7e\t\r\n]/g, "k");
          process.env[keyName] = raw;
          const stripped = raw.replace(/\s/g, "");
          const res = authConfig(keyName);
          if (stripped === "") {
            assert.equal(res, null);
          } else {
            assert.notEqual(res, null);
            assert.equal(/[\r\n]/.test(res!), false);
            const prefix = 'header = "Authorization: Bearer ';
            assert.ok(res!.startsWith(prefix) && res!.endsWith('"'));
            const inner = res!.slice(prefix.length, -1);
            const unescaped = inner.replace(/\\(["\\])/g, "$1");
            assert.equal(unescaped, stripped);
          }
        },
      ),
      RUNS_1000,
    );
  } finally {
    if (saved === undefined) delete process.env[keyName];
    else process.env[keyName] = saved;
  }
});
