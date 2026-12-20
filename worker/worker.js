// Volvo token holder + command proxy (Cloudflare Worker, module syntax).
//
// Bindings:  Durable Object TOKEN (class TokenStore) owns the tokens;
//            KV namespace TOKENS is only read once, to move an old refresh token over.
// Secrets:   CLIENT_ID, CLIENT_SECRET, VCC_API_KEY, VIN, APP_KEY
// Cron:      "*/15 * * * *" keeps the Volvo session active.
//
// Every request needs header  x-app-key: <APP_KEY>
//   GET  /status  -> { locked, lockState, battery, ... }
//   POST /lock    -> { command, status, message }
//   POST /unlock  -> { command, status, message }
//   POST /toggle  -> unlock if LOCKED, else lock; does nothing while the car is in use
// Every response has a "text" field meant for notifications.
//   POST /seed    body {"refresh_token": "..."}  (sent by VolvoLogin)

import { DurableObject } from "cloudflare:workers";

const TOKEN_URL = "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect/token";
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
    await tokenStore(env).token(null, "cron");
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
    if (!this.inflight) this.inflight = this.refresh(by).finally(() => { this.inflight = null; });
    return this.inflight;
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
    await this.ctx.storage.put({ refresh: refreshToken, seededAt: new Date().toISOString() });
    await this.ctx.storage.delete("access");
    await this.log({ event: "login", ...info });
    return { ok: true };
  }

  // For VolvoDebug: when the token was last refreshed and the last error, if any.
  async info() {
    const m = await this.ctx.storage.get(["lastRefresh", "lastError", "seededAt", "access", "history"]);
    const access = m.get("access");
    const history = m.get("history") || [];
    return {
      lastRefresh: m.get("lastRefresh") ?? null,
      lastError: m.get("lastError") ?? null,
      seededAt: m.get("seededAt") ?? null,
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
