// Volvo token holder + command proxy (Cloudflare Worker, module syntax).
//
// Bindings:  Durable Object TOKEN (class TokenStore) owns the tokens;
//            KV namespace TOKENS is only read once, to move an old refresh token over.
// Secrets:   CLIENT_ID, CLIENT_SECRET, VCC_API_KEY, VIN, APP_KEY
//            VOLVO_EMAIL, VOLVO_PASSWORD (optional): lets the Worker sign in to Volvo by itself.
// Cron:      "*/15 * * * *" keeps the Volvo session active, and signs in again before
//            Volvo's 12-hour session limit runs out.
//
// Every request needs header  x-app-key: <APP_KEY>
//   GET  /status  -> { locked, lockState, battery, ... }
//   POST /lock    -> { command, status, message }
//   POST /unlock  -> { command, status, message }
//   POST /toggle  -> unlock if LOCKED, else lock; does nothing while the car is in use
// Every response has a "text" field meant for notifications.
//   POST /seed    body {"refresh_token": "..."}  (sent by VolvoLogin)

import { DurableObject } from "cloudflare:workers";

const AUTH_URL = "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect/auth";
const TOKEN_URL = "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect/token";
const REDIRECT = "https://felipeml.github.io/volvo-callback/"; // must match the Volvo app's redirect URI
const SCOPE = "openid conve:lock conve:unlock conve:lock_status conve:doors_status conve:engine_status energy:state:read";
// Volvo ends a session 12 hours after sign-in, whatever the refreshes. Sign in again a bit before.
const RENEW_AFTER_MS = 10 * 3600_000; // leaves 8 tries (one per cron run) before the 12 hours are up
const CV = "https://api.volvocars.com/connected-vehicle/v2/vehicles/";
const ENERGY = "https://api.volvocars.com/energy/v2/vehicles/";

export default {
  async fetch(req, env) {
    if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    try {
      switch (`${req.method} ${path}`) {
        case "GET /status":
          return json(await status(env));
        case "POST /lock":
          return json(await command(env, "lock"));
        case "POST /unlock":
          return json(await command(env, "unlock"));
        case "POST /toggle": {
          // Unlocks only if the car reports LOCKED; anything else (unlocked/unknown) locks.
          const vin = encodeURIComponent(env.VIN);
          await accessToken(env);
          const [doors, engine] = await Promise.allSettled([
            volvo(env, `${CV}${vin}/doors`),
            volvo(env, `${CV}${vin}/engine-status`),
          ]);
          if (doors.status === "rejected") throw doors.reason;
          if (engine.status === "fulfilled" && engine.value?.data?.engineStatus?.value === "RUNNING") {
            return json({ command: null, status: "IN_USE", text: "Car is in use, nothing sent" });
          }
          const locked = doors.value?.data?.centralLock?.value === "LOCKED";
          return json(await command(env, locked ? "unlock" : "lock"));
        }
        case "POST /seed": {
          const body = await req.json().catch(() => ({}));
          if (!body.refresh_token) return json({ error: "missing refresh_token" }, 400);
          return json(await tokenStore(env).seed(body.refresh_token, {
            refreshExpiresIn: body.refresh_expires_in ?? null, scope: body.scope ?? null,
          }));
        }
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (e) {
      return json({ error: e.message, text: "Error: " + e.message, needsLogin: !!e.needsLogin }, e.status || 500);
    }
  },

  // Uses the session every 15 minutes (refreshing when the access token is near expiry),
  // so it never sits idle long enough for Volvo to end it.
  async scheduled(event, env) {
    await tokenStore(env).cron();
  },
};

function authorized(req, env) {
  const enc = new TextEncoder();
  const got = enc.encode(req.headers.get("x-app-key") || "");
  const want = enc.encode(env.APP_KEY || "");
  if (want.length < 16 || got.length !== want.length) return false;
  return crypto.subtle.timingSafeEqual(got, want);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// ---- tokens ----
// One Durable Object owns the tokens. It handles requests one at a time and shares a
// single in-flight refresh, so a refresh token is never used twice. Before this, parallel
// requests (widgets, complication, shortcuts) could each refresh with the same token;
// Volvo rotates refresh tokens, so the second use was rejected and the login was lost.
export class TokenStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.inflight = null;
  }

  // A valid access token. `rejected` is a token the Volvo API just refused: get a new one.
  // `by` says who asked ("cron" or "request"), for the history log.
  async token(rejected, by = "request") {
    const a = await this.ctx.storage.get("access");
    if (a && a.token !== rejected && a.exp > Date.now() + 60_000) return { token: a.token };
    return this.once(() => this.refreshOrSignIn(by));
  }

  // Runs fn unless a refresh or sign-in is already running, in which case its result is shared.
  once(fn) {
    if (!this.inflight) this.inflight = fn().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async refreshOrSignIn(by) {
    const r = await this.refresh(by);
    if (!r.needsLogin) return r;
    const s = await this.signIn(by);
    return s.token ? s : { ...r, error: r.error + " Automatic sign-in: " + s.error };
  }

  // Every 15 minutes: sign in again when the session is close to Volvo's 12-hour limit,
  // otherwise just keep it in use.
  async cron() {
    // No sessionStart yet (logins from before automatic sign-in) counts as old: sign in now.
    const start = Date.parse((await this.ctx.storage.get("sessionStart")) || "") || 0;
    if (this.env.VOLVO_EMAIL && Date.now() - start > RENEW_AFTER_MS) {
      return this.once(async () => {
        const s = await this.signIn("cron-renew");
        return s.token ? s : this.refresh("cron");
      });
    }
    return this.token(null, "cron");
  }

  // Signs in with VOLVO_EMAIL / VOLVO_PASSWORD. If the password was refused it waits
  // (1h, 2h, 4h ... 12h) before trying again, so a wrong password can't lock the Volvo account.
  // If it failed before the password was sent (e.g. Volvo's bot check said no), it tries
  // again at the next cron run.
  async signIn(by) {
    const st = this.ctx.storage;
    if (!this.env.VOLVO_EMAIL || !this.env.VOLVO_PASSWORD) return { error: "no VOLVO_EMAIL / VOLVO_PASSWORD secrets", needsLogin: true };
    const backoff = await st.get("signInBackoff");
    // A failure before the password was sent only waits until the next cron run.
    const wait = backoff && (backoff.trail?.some((s) => s.label === "credentials")
      ? backoff.until : Math.min(backoff.until, Date.parse(backoff.at) + 14 * 60_000));
    if (wait > Date.now()) {
      return { error: `paused until ${new Date(wait).toISOString()} after: ${backoff.error}`, needsLogin: true };
    }
    let t;
    const trail = [];
    try {
      t = await volvoSignIn(this.env, trail);
    } catch (e) {
      const sent = trail.some((s) => s.label === "credentials");
      const failures = sent ? (backoff?.failures || 0) + 1 : backoff?.failures || 0;
      const until = Date.now() + (sent ? Math.min(2 ** (failures - 1), 12) * 3600_000 : 14 * 60_000);
      await st.put("signInBackoff", { until, failures, error: e.message, at: new Date().toISOString(), trail });
      await this.log({ event: "sign-in", ok: false, by, error: e.message });
      await this.report({ ok: false, by, error: e.message, retryAfter: new Date(until).toISOString(), trail });
      return { error: e.message, needsLogin: true };
    }
    const now = Date.now();
    await st.put({
      refresh: t.refresh_token,
      access: { token: t.access_token, exp: now + (t.expires_in || 300) * 1000 },
      sessionStart: new Date(now).toISOString(),
      lastSignIn: { at: new Date(now).toISOString(), by, refreshExpiresIn: t.refresh_expires_in ?? null, trail },
    });
    await st.delete(["signInBackoff", "lastError"]);
    await this.log({ event: "sign-in", ok: true, by, refreshExpiresIn: t.refresh_expires_in ?? null });
    await this.report({ ok: true, by, refreshExpiresIn: t.refresh_expires_in ?? null, trail });
    return { token: t.access_token };
  }

  // Last sign-in result in KV too, readable from the Cloudflare dashboard/API. No secrets in it.
  async report(r) {
    await this.env.TOKENS.put("last_sign_in", JSON.stringify({ at: new Date().toISOString(), ...r })).catch(() => {});
  }

  // Keeps the last 60 token events (refreshes, failures, logins) for VolvoDebug.
  async log(entry) {
    const h = (await this.ctx.storage.get("history")) || [];
    h.push({ at: new Date().toISOString(), ...entry });
    while (h.length > 60) h.shift();
    await this.ctx.storage.put("history", h);
  }

  async refresh(by = "request") {
    const st = this.ctx.storage;
    let rt = await st.get("refresh");
    if (!rt) {
      rt = await this.env.TOKENS.get("refresh_token"); // one-time move from the old KV store
      if (rt) await st.put("refresh", rt);
    }
    if (!rt) return { error: "No refresh token. Run VolvoLogin.", needsLogin: true };

    let res, t;
    try {
      res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Authorization: "Basic " + btoa(`${this.env.CLIENT_ID}:${this.env.CLIENT_SECRET}`),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt }),
      });
      t = await res.json().catch(() => ({}));
    } catch (e) {
      await st.put("lastError", { at: new Date().toISOString(), error: "network", description: e.message });
      await this.log({ ok: false, by, error: "network", description: e.message });
      return { error: "Volvo login server unreachable: " + e.message };
    }

    if (!res.ok || !t.access_token) {
      const needsLogin = t.error === "invalid_grant";
      await st.put("lastError", {
        at: new Date().toISOString(), status: res.status,
        error: t.error ?? null, description: t.error_description ?? null,
      });
      await this.log({ ok: false, by, status: res.status, error: t.error ?? null, description: t.error_description ?? null });
      const why = t.error_description || t.error || `HTTP ${res.status}`;
      return { error: `Token refresh failed: ${why}` + (needsLogin ? ". Run VolvoLogin." : ""), needsLogin };
    }

    const now = Date.now();
    await st.put({
      refresh: t.refresh_token || rt,
      access: { token: t.access_token, exp: now + (t.expires_in || 1800) * 1000 },
      lastRefresh: {
        at: new Date(now).toISOString(),
        expiresIn: t.expires_in ?? null,
        refreshExpiresIn: t.refresh_expires_in ?? null, // 0 usually means an offline token with no idle limit
        rotated: !!t.refresh_token && t.refresh_token !== rt,
        scope: t.scope ?? null,
      },
    });
    await this.log({ ok: true, by, refreshExpiresIn: t.refresh_expires_in ?? null, offline: /offline_access/.test(t.scope || "") });
    return { token: t.access_token };
  }

  // New login from VolvoLogin. lastError is kept (it explains why the old login ended).
  async seed(refreshToken, info = {}) {
    const now = new Date().toISOString();
    await this.ctx.storage.put({ refresh: refreshToken, seededAt: now, sessionStart: now });
    await this.ctx.storage.delete(["access", "signInBackoff"]);
    await this.log({ event: "login", ...info });
    return { ok: true };
  }

  // For VolvoDebug: when the token was last refreshed and the last error, if any.
  async info() {
    const m = await this.ctx.storage.get(["lastRefresh", "lastError", "seededAt", "access", "history", "sessionStart", "lastSignIn", "signInBackoff"]);
    const access = m.get("access");
    const history = m.get("history") || [];
    return {
      lastRefresh: m.get("lastRefresh") ?? null,
      lastError: m.get("lastError") ?? null,
      seededAt: m.get("seededAt") ?? null,
      sessionStart: m.get("sessionStart") ?? null,
      autoSignIn: !!(this.env.VOLVO_EMAIL && this.env.VOLVO_PASSWORD),
      lastSignIn: m.get("lastSignIn") ?? null,
      signInBackoff: m.get("signInBackoff") ?? null,
      accessExpiresAt: access ? new Date(access.exp).toISOString() : null,
      // Newest first; successes in a row are shown once with a count, to keep it short.
      history: compactHistory(history).slice(0, 15),
    };
  }
}

function compactHistory(h) {
  const out = [];
  for (const e of [...h].reverse()) {
    const last = out[out.length - 1];
    if (last && e.ok && last.ok && last.by === e.by && last.offline === e.offline) {
      last.count = (last.count || 1) + 1;
      last.oldest = e.at;
      last.minRefreshExpiresIn = Math.min(last.minRefreshExpiresIn ?? last.refreshExpiresIn, e.refreshExpiresIn ?? Infinity);
    } else out.push({ ...e });
  }
  return out;
}

function tokenStore(env) {
  return env.TOKEN.get(env.TOKEN.idFromName("volvo"));
}

async function accessToken(env, rejected = null) {
  const r = await tokenStore(env).token(rejected);
  if (r.error) {
    const e = fail(r.needsLogin ? 401 : 502, r.error);
    e.needsLogin = !!r.needsLogin;
    throw e;
  }
  return r.token;
}

// Calls the Volvo API; if it refuses the token, gets a new one and retries once.
async function volvo(env, url, method = "GET", rejected = null) {
  const token = await accessToken(env, rejected);
  const headers = { Authorization: `Bearer ${token}`, "vcc-api-key": env.VCC_API_KEY, Accept: "application/json" };
  const init = { method, headers };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    init.body = "{}";
  }
  const res = await fetch(url, init);
  if (res.status === 401 && !rejected) return volvo(env, url, method, token);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || JSON.stringify(body).slice(0, 200);
    throw fail(502, `Volvo ${res.status}: ${msg}`);
  }
  return body;
}

async function status(env) {
  const vin = encodeURIComponent(env.VIN);
  // Refresh once up front so the parallel calls share a token. If the login is gone,
  // still answer with the token history so VolvoDebug can show why.
  try {
    await accessToken(env);
  } catch (e) {
    return {
      needsLogin: !!e.needsLogin, error: e.message, errors: [e.message], warnings: [],
      locked: null, inUse: null, battery: null, rangeKm: null, summary: "--km\n--%",
      token: await tokenStore(env).info(),
    };
  }
  const [doors, energy, engine] = await Promise.allSettled([
    volvo(env, `${CV}${vin}/doors`),
    volvo(env, `${ENERGY}${vin}/state`),
    volvo(env, `${CV}${vin}/engine-status`),
  ]);

  const out = { locked: null, lockState: null, inUse: null, battery: null, range: null, rangeUnit: null, errors: [], warnings: [] };
  out.token = await tokenStore(env).info();

  // Tells the widget to start VolvoLogin when the Volvo login itself is gone.
  out.needsLogin = [doors, energy, engine].some(r => r.status === "rejected" && r.reason.needsLogin);

  // "In use" = car is switched on. Needs the conve:engine_status scope; failures don't block the rest.
  if (engine.status === "fulfilled") {
    out.engineStatus = engine.value?.data?.engineStatus?.value ?? null;
    out.inUse = out.engineStatus === "RUNNING";
  } else {
    out.warnings.push("engine: " + engine.reason.message);
  }

  if (doors.status === "fulfilled") {
    const lock = doors.value?.data?.centralLock;
    out.lockState = lock?.value ?? null;
    out.locked = lock?.value === "LOCKED" ? true : lock?.value === "UNLOCKED" ? false : null;
    out.lockUpdatedAt = lock?.timestamp ?? null;
  } else {
    out.errors.push("doors: " + doors.reason.message);
  }

  if (energy.status === "fulfilled") {
    out.battery = energy.value?.batteryChargeLevel?.value ?? null;
    out.batteryUpdatedAt = energy.value?.batteryChargeLevel?.updatedAt ?? null;
    out.range = energy.value?.electricRange?.value ?? null;
    out.rangeUnit = energy.value?.electricRange?.unit ?? null;
    // Ready-made km value (Volvo reports miles for this car), rounded up like the widget.
    out.rangeKm = out.range == null ? null
      : Math.ceil(/^mi/i.test(out.rangeUnit || "") ? out.range * 1.609344 : out.range);
    const e = energy.value || {};
    out.chargingStatus = e.chargingStatus?.value ?? null;          // e.g. CHARGING, IDLE, DONE
    out.charging = out.chargingStatus === "CHARGING";
    out.chargerConnected = e.chargerConnectionStatus?.value ? e.chargerConnectionStatus.value === "CONNECTED" : null;
    out.chargeTarget = e.targetBatteryChargeLevel?.value ?? null;  // e.g. 90
    out.minutesToTarget = e.estimatedChargingTimeToTargetBatteryChargeLevel?.value ?? null;
    out.chargingPower = e.chargingPower?.value ?? null;
    out.energyFields = Object.keys(e);                              // for debugging field names
  } else {
    // Fallback: older Connected Vehicle endpoint.
    try {
      const b = await volvo(env, `${CV}${vin}/battery-charge-level`);
      out.battery = b?.data?.batteryChargeLevel?.value ?? null;
      out.batteryUpdatedAt = b?.data?.batteryChargeLevel?.timestamp ?? null;
    } catch (e) {
      out.errors.push("battery: " + energy.reason.message + " / " + e.message);
    }
  }
  // Text for watch complications: range on top, battery below, e.g. "298km\n 82%".
  // The battery line is padded with figure spaces (digit-wide, U+2007) so it sits
  // roughly centred under the range; widths are approximate SF Pro em values.
  const top = out.rangeKm != null ? out.rangeKm + "km" : "--km";
  const bottom = out.battery != null ? Math.round(out.battery) + "%" : "--%";
  const em = { k: 0.55, m: 0.87, "%": 0.88, "-": 0.4 };
  const width = (t) => [...t].reduce((w, ch) => w + (em[ch] ?? 0.6), 0);
  const pad = Math.max(0, Math.round((width(top) - width(bottom)) / 2 / 0.6));
  out.summary = top + "\n" + "\u2007".repeat(pad) + bottom;
  return out;
}

async function command(env, name) {
  const body = await volvo(env, `${CV}${encodeURIComponent(env.VIN)}/commands/${name}`, "POST");
  const status = body?.data?.invokeStatus ?? null;
  const message = body?.data?.message || "";
  const verb = name === "lock" ? "Lock" : "Unlock";
  const text = status === "COMPLETED" || status === "SUCCESS"
    ? (name === "lock" ? "Locked" : "Unlocked")
    : `${verb}: ${status || "no status"}${message ? " (" + message + ")" : ""}`;
  return { command: name, status, message, text };
}

// ---- automatic sign-in ----
// Walks Volvo's sign-in pages the way a browser would: region page ("Americas"), then the
// email/password form, then back to our redirect URI with a code, which is exchanged for
// tokens. `trail` collects each step (address without query values, status, page id) so a
// failure can be read in VolvoDebug. The password is only ever sent in the form POST.
async function volvoSignIn(env, trail) {
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const browser = new Browser(trail);

  let page = await browser.go(AUTH_URL + "?" + new URLSearchParams({
    response_type: "code", response_mode: "query", client_id: env.CLIENT_ID, redirect_uri: REDIRECT,
    scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256",
  }));

  let sentPassword = false;
  for (let i = 0; i < 8 && !page.done; i++) {
    const kc = kcContext(page.html);
    const form = passwordForm(page.html, page.url);
    if (kc.pageId === "region-select") {
      page = await browser.post(kc.loginAction, { region: "federated" }, "region");
    } else if (form || kc.pageId === "login" || kc.pageId === "login-password") {
      if (sentPassword) throw new Error("Volvo rejected the sign-in: " + (kc.message || pageText(page.html)));
      sentPassword = true;
      if (form) {
        const fields = { ...form.fields };
        if (form.user) fields[form.user] = env.VOLVO_EMAIL;
        fields[form.pass] = env.VOLVO_PASSWORD;
        if (form.remember) fields[form.remember.name] = form.remember.value || "on";
        page = await browser.post(form.action, fields, "credentials");
      } else {
        page = await browser.post(kc.loginAction, {
          username: env.VOLVO_EMAIL, password: env.VOLVO_PASSWORD, rememberMe: "on", credentialId: "",
        }, "credentials");
      }
    } else if (kc.pageId === "login-username") {
      page = await browser.post(kc.loginAction, { username: env.VOLVO_EMAIL, rememberMe: "on" }, "username");
    } else {
      throw new Error(`unexpected Volvo page "${kc.pageId || kc.title || "?"}"` + (kc.message ? ": " + kc.message : ""));
    }
  }
  if (!page.done) throw new Error("sign-in did not finish");

  const back = new URL(page.url);
  if (back.searchParams.get("state") !== state) throw new Error("state mismatch");
  const code = back.searchParams.get("code");
  if (!code) throw new Error("Volvo returned no code: " + (back.searchParams.get("error_description") || back.searchParams.get("error") || "?"));

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${env.CLIENT_ID}:${env.CLIENT_SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier }),
  });
  const t = await res.json().catch(() => ({}));
  if (!t.refresh_token) throw new Error("code exchange failed: " + (t.error_description || t.error || `HTTP ${res.status}`));
  return t;
}

// Minimal browser: keeps cookies per host and follows redirects until it reaches REDIRECT.
class Browser {
  constructor(trail) {
    this.jar = new Map();
    this.trail = trail;
    this.page = null; // address of the page on screen, sent as Referer like Safari does
  }

  post(url, fields, label) {
    if (!url) throw new Error(`no form address for ${label}`);
    return this.go(url, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: new URL(this.page).origin, "Cache-Control": "max-age=0" },
    }, label);
  }

  async go(url, init = {}, label = "") {
    // Sec-Fetch-Site for the whole navigation: the least related hop wins, as in browsers.
    const rank = ["same-origin", "same-site", "cross-site"];
    let site = this.page ? "same-origin" : "none";
    for (let hop = 0; hop < 15; hop++) {
      if (url.startsWith(REDIRECT)) {
        this.trail.push({ label, url: shape(url), done: true });
        return { done: true, url };
      }
      const host = new URL(url).host;
      if (this.page) {
        const from = new URL(this.page);
        const s = from.host === host ? "same-origin" : siteOf(from.host) === siteOf(host) ? "same-site" : "cross-site";
        if (site === "none" || rank.indexOf(s) > rank.indexOf(site)) site = s;
      }
      const cookie = [...this.jar].filter(([k]) => k.startsWith(host + "|")).map(([k, v]) => `${k.slice(host.length + 1)}=${v}`).join("; ");
      const res = await fetch(url, {
        ...init,
        redirect: "manual",
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": site,
          ...(this.page ? { Referer: this.page } : {}),
          Priority: "u=0, i",
          ...(init.headers || {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      for (const c of res.headers.getSetCookie()) {
        const kv = c.split(";")[0];
        const eq = kv.indexOf("=");
        const domain = (c.match(/;\s*domain=\.?([^;]+)/i) || [])[1];
        // Cookies for a parent domain are stored for this host; good enough for these pages.
        this.jar.set(`${host}|${kv.slice(0, eq).trim()}`, kv.slice(eq + 1));
        if (domain && domain !== host) this.jar.set(`${domain}|${kv.slice(0, eq).trim()}`, kv.slice(eq + 1));
      }
      const step = { label, method: init.method || "GET", url: shape(url), status: res.status };
      this.trail.push(step);
      label = "";
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        url = new URL(loc, url).href;
        init = {}; // redirects after a POST are followed with GET
        continue;
      }
      const html = await res.text();
      this.page = url;
      const kc = kcContext(html);
      step.page = kc.pageId || kc.title || null;
      if (kc.message) step.message = kc.message;
      if (res.status >= 400 && !kc.pageId) throw new Error(`Volvo sign-in page answered HTTP ${res.status}`);
      return { done: false, url, html };
    }
    throw new Error("too many redirects");
  }
}

// "auth.us.volvocars.com" -> "volvocars.com"
function siteOf(host) {
  return host.split(".").slice(-2).join(".");
}

// Address without query values, for the trail.
function shape(u) {
  const x = new URL(u);
  return x.origin + x.pathname + (x.search ? " ?" + [...x.searchParams.keys()].join(",") : "");
}

// Reads the Keycloak page data (Volvo's pages are built in the browser from it).
function kcContext(html) {
  const str = (key) => {
    const m = html.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    return m ? m[1].replace(/\\\//g, "/").replace(/\\u0026|&amp;/g, "&") : null;
  };
  const msg = html.match(/"message"\s*:\s*\{[^}]*?"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return {
    pageId: html.includes("kcContext") ? str("pageId") : null,
    loginAction: str("loginAction"),
    message: msg ? msg[1] : null,
    title: (html.match(/<title[^>]*>([^<]*)/i) || [])[1]?.trim() || null,
  };
}

// A plain HTML form with a password field, if the page has one.
function passwordForm(html, base) {
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attr = (src, name) => (src.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i")) || [])[2] ?? null;
    const inputs = [...m[2].matchAll(/<input\b[^>]*>/gi)].map((i) => ({
      name: attr(i[0], "name"), type: (attr(i[0], "type") || "text").toLowerCase(), value: attr(i[0], "value") ?? "",
    })).filter((i) => i.name);
    const pass = inputs.find((i) => i.type === "password");
    if (!pass) continue;
    const user = inputs.find((i) => ["text", "email"].includes(i.type) && /user|mail|login|identifier/i.test(i.name));
    const fields = {};
    for (const i of inputs) if (["hidden", "submit"].includes(i.type)) fields[i.name] = i.value.replace(/&amp;/g, "&");
    const remember = inputs.find((i) => i.type === "checkbox" && /remember/i.test(i.name));
    const action = (attr(m[1], "action") || "").replace(/&amp;/g, "&");
    return { action: new URL(action || base, base).href, user: user?.name, pass: pass.name, remember, fields };
  }
  return null;
}

function pageText(html) {
  return html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}
