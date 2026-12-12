import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleWeb, loginPage } from "../src/web.ts";
import { LOGIN_FILE, LoginThrottle, passwordMatches, readLogin, sessionToken, setLogin, tokenMatches } from "../src/login.ts";

const KEY = "ab".repeat(24);
const PW = "correct-horse-battery";

async function board(opts: { publicHost?: string | null; login?: boolean; throttle?: LoginThrottle } = {}) {
  const home = mkdtempSync(join(tmpdir(), "aw-login-"));
  if (opts.login !== false) setLogin(home, "michael", PW);
  const logs: string[] = [];
  const h = { cfg: { publicHost: opts.publicHost ?? null }, store: { log: (_t: unknown, k: string, d: string) => logs.push(`${k}: ${d}`) } } as any;
  const server: Server = createServer(async (req, res) => {
    if (!(await handleWeb(h, KEY, req, res, { home, throttle: opts.throttle ?? new LoginThrottle() }))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const req = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init });
  const signIn = (user: string, password: string, headers: Record<string, string> = {}) =>
    req("/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams({ user, password }).toString(),
    });
  return { home, logs, req, signIn, close: () => server.close() };
}

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];

test("setLogin stores only a salted hash, readable by the owner alone", () => {
  const home = mkdtempSync(join(tmpdir(), "aw-login-"));
  const l = setLogin(home, "michael", PW);
  const raw = readFileSync(join(home, LOGIN_FILE), "utf8");
  assert.ok(!raw.includes(PW));
  assert.equal(statSync(join(home, LOGIN_FILE)).mode & 0o777, 0o600);
  assert.deepEqual(readLogin(home), l);
  assert.equal(passwordMatches(l, "michael", PW), true);
  assert.equal(passwordMatches(l, " Michael ", PW), true); // phones capitalize the first letter
  assert.equal(passwordMatches(l, "michael", PW + "x"), false);
  assert.equal(passwordMatches(l, "eva", PW), false);
  assert.throws(() => setLogin(home, "michael", "short"), /at least 8/);
  assert.throws(() => setLogin(home, "bad user", PW), /username/);
});

test("session tokens stop working when the password or the web key changes", () => {
  const home = mkdtempSync(join(tmpdir(), "aw-login-"));
  const a = setLogin(home, "michael", PW);
  const t = sessionToken(KEY, a);
  assert.equal(tokenMatches(t, KEY, a), true);
  assert.equal(tokenMatches(t, "cd".repeat(24), a), false);
  assert.equal(tokenMatches(t, KEY, setLogin(home, "michael", PW)), false); // new salt, new hash
  assert.equal(tokenMatches(t, KEY, null), false);
  assert.equal(tokenMatches(undefined, KEY, a), false);
});

test("LoginThrottle blocks after too many failures, then lets up", () => {
  let now = 0;
  const t = new LoginThrottle(3, 1000, () => now);
  t.fail();
  t.fail();
  assert.equal(t.blocked(), false);
  t.fail();
  assert.equal(t.blocked(), true);
  now = 1001;
  assert.equal(t.blocked(), false);
});

test("signed out, / shows the sign-in form and the API says 401", async () => {
  const b = await board();
  try {
    const page = await b.req("/");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<form method="post" action="\/login">/);
    assert.match(html, /name="viewport"/);
    assert.equal((await b.req("/api/state")).status, 401);
    assert.equal((await b.req("/web/app.js")).status, 401);
  } finally {
    b.close();
  }
});

test("with no password set, the sign-in page says how to set one", async () => {
  const b = await board({ login: false });
  try {
    const html = await (await b.req("/")).text();
    assert.doesNotMatch(html, /<form/);
    assert.match(html, /harness password michael/);
    assert.equal((await b.signIn("michael", PW)).status, 401);
  } finally {
    b.close();
  }
});

test("the right username and password sign the browser in; the cookie opens the board", async () => {
  const b = await board();
  try {
    const res = await b.signIn("michael", PW);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/");
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^aw_session=[A-Za-z0-9_-]+\.[a-f0-9]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+$/);
    const cookie = cookieOf(res);
    const page = await b.req("/", { headers: { cookie } });
    assert.match(await page.text(), /id="lanes"/); // the board itself
    const me = await (await b.req("/api/login", { headers: { cookie } })).json();
    assert.deepEqual(me, { ok: true, user: "michael", defaultUser: "michael", via: "password" });
    // A made-up token doesn't.
    assert.equal((await b.req("/api/login", { headers: { cookie: `aw_session=bWljaGFlbA.${"0".repeat(64)}` } })).status, 401);
  } finally {
    b.close();
  }
});

test("a wrong password is refused, and repeated guesses are throttled", async () => {
  const b = await board({ throttle: new LoginThrottle(2, 60_000) });
  try {
    const bad = await b.signIn("michael", "nope-nope-nope");
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("set-cookie"), null);
    assert.match(await bad.text(), /don&#39;t match/);
    await b.signIn("michael", "still-wrong");
    const blocked = await b.signIn("michael", PW);
    assert.equal(blocked.status, 429);
  } finally {
    b.close();
  }
});

test("behind the public host the session cookie is Secure", async () => {
  const b = await board({ publicHost: "aw.exe.xyz" });
  try {
    const res = await b.signIn("michael", PW, { "x-forwarded-proto": "https" });
    assert.match(res.headers.get("set-cookie") ?? "", /; Secure$/);
  } finally {
    b.close();
  }
});

test("sign out clears both cookies", async () => {
  const b = await board();
  try {
    const res = await b.req("/logout", { method: "POST" });
    assert.equal(res.status, 303);
    const cookies = res.headers.getSetCookie();
    assert.ok(cookies.some((c) => c.startsWith("aw_session=;") && c.includes("Max-Age=0")));
    assert.ok(cookies.some((c) => c.startsWith("harness_key=;") && c.includes("Max-Age=0")));
  } finally {
    b.close();
  }
});

test("changing the password: a password session needs the current one and stays signed in", async () => {
  const b = await board();
  try {
    const cookie = cookieOf(await b.signIn("michael", PW));
    const post = (body: unknown, c = cookie) => b.req("/api/login", { method: "POST", headers: { cookie: c, "content-type": "application/json" }, body: JSON.stringify(body) });
    const wrong = await (await post({ user: "michael", current: "nope", password: "new-password-1" })).json();
    assert.equal(wrong.ok, false);
    assert.match(wrong.message, /current password/);
    const short = await (await post({ user: "michael", current: PW, password: "x" })).json();
    assert.match(short.message, /at least 8/);

    const res = await post({ user: "michael", current: PW, password: "new-password-1" });
    assert.equal((await res.json()).ok, true);
    const fresh = cookieOf(res);
    assert.notEqual(fresh, cookie);
    assert.equal((await b.req("/api/login", { headers: { cookie } })).status, 401); // the old session is gone
    assert.equal((await b.req("/api/login", { headers: { cookie: fresh } })).status, 200);
    assert.equal((await b.signIn("michael", PW)).status, 401);
    assert.equal((await b.signIn("michael", "new-password-1")).status, 303);
    assert.ok(b.logs.some((l) => l.startsWith("web-login:")));
  } finally {
    b.close();
  }
});

test("the web key can set a first password, or reset a forgotten one, without the current one", async () => {
  const b = await board({ login: false });
  try {
    const keyCookie = `harness_key=${KEY}`;
    const me = await (await b.req("/api/login", { headers: { cookie: keyCookie } })).json();
    assert.deepEqual(me, { ok: true, user: null, defaultUser: "michael", via: "key" });
    const r = await (
      await b.req("/api/login", { method: "POST", headers: { cookie: keyCookie, "content-type": "application/json" }, body: JSON.stringify({ user: "michael", password: PW }) })
    ).json();
    assert.equal(r.ok, true);
    assert.equal(readLogin(b.home)?.user, "michael");
    assert.equal((await b.signIn("michael", PW)).status, 303);
  } finally {
    b.close();
  }
});

test("loginPage escapes what it echoes back", () => {
  assert.match(loginPage({ configured: true, user: `"><script>` }), /&quot;&gt;&lt;script&gt;/);
});
