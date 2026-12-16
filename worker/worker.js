// Volvo token holder + command proxy (Cloudflare Worker, module syntax).
//
// Bindings:  KV namespace TOKENS
// Secrets:   CLIENT_ID, CLIENT_SECRET, VCC_API_KEY, VIN, APP_KEY
// Cron:      e.g. "0 4 * * *" keeps the refresh token alive.
//
// Every request needs header  x-app-key: <APP_KEY>
//   GET  /status  -> { locked, lockState, battery, ... }
//   POST /lock    -> { command, status, message }
//   POST /unlock  -> { command, status, message }
//   POST /toggle  -> unlock if LOCKED, else lock; does nothing while the car is in use
// Every response has a "text" field meant for notifications.
//   POST /seed    body {"refresh_token": "..."}  (sent by VolvoLogin)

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
          await env.TOKENS.put("refresh_token", body.refresh_token);
          await env.TOKENS.delete("access_token");
          return json({ ok: true });
        }
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (e) {
      return json({ error: e.message, text: "Error: " + e.message }, e.status || 500);
    }
  },

  async scheduled(event, env) {
    await refresh(env);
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

async function accessToken(env) {
  const cached = await env.TOKENS.get("access_token", "json");
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  return refresh(env);
}

async function refresh(env) {
  const rt = await env.TOKENS.get("refresh_token");
  if (!rt) throw fail(401, "No refresh token. Run VolvoLogin.");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${env.CLIENT_ID}:${env.CLIENT_SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt }),
  });
  const t = await res.json().catch(() => ({}));
  if (!res.ok || !t.access_token) {
    const why = t.error_description || t.error || `HTTP ${res.status}`;
    throw fail(401, `Token refresh failed: ${why}. Run VolvoLogin.`);
  }
  if (t.refresh_token) await env.TOKENS.put("refresh_token", t.refresh_token);
  await env.TOKENS.put(
    "access_token",
    JSON.stringify({ token: t.access_token, exp: Date.now() + (t.expires_in || 1800) * 1000 })
  );
  return t.access_token;
}

// Calls the Volvo API; on a 401 with a cached token, refreshes once and retries.
async function volvo(env, url, method = "GET", retried = false) {
  const token = retried ? await refresh(env) : await accessToken(env);
  const headers = { Authorization: `Bearer ${token}`, "vcc-api-key": env.VCC_API_KEY, Accept: "application/json" };
  const init = { method, headers };
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
    init.body = "{}";
  }
  const res = await fetch(url, init);
  if (res.status === 401 && !retried) return volvo(env, url, method, true);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || JSON.stringify(body).slice(0, 200);
    throw fail(502, `Volvo ${res.status}: ${msg}`);
  }
  return body;
}

async function status(env) {
  const vin = encodeURIComponent(env.VIN);
  await accessToken(env); // refresh once up front so the parallel calls share a token
  const [doors, energy, engine] = await Promise.allSettled([
    volvo(env, `${CV}${vin}/doors`),
    volvo(env, `${ENERGY}${vin}/state`),
    volvo(env, `${CV}${vin}/engine-status`),
  ]);

  const out = { locked: null, lockState: null, inUse: null, battery: null, range: null, rangeUnit: null, errors: [], warnings: [] };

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
