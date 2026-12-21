// Name this script exactly "VolvoLogin" in Scriptable.
// Needs in iCloud Drive/Scriptable: volvo_client_id.txt, volvo_client_secret.txt,
// volvo_worker_url.txt, volvo_worker_key.txt

const REDIRECT = "https://felipeml.github.io/volvo-callback/";
const AUTH = "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect";
const SCOPE = "openid conve:lock conve:unlock conve:lock_status conve:doors_status conve:engine_status energy:state:read";

const fm = FileManager.iCloud();
const dir = fm.documentsDirectory();
async function readFile(name) {
  const p = fm.joinPath(dir, name);
  if (!fm.fileExists(p)) throw new Error("Missing " + name + " in iCloud Drive/Scriptable");
  await fm.downloadFileFromiCloud(p);
  return fm.readString(p).trim();
}

function sha256(ascii) {
  const K = [], H = [];
  let n = 2, c = 0;
  const isPrime = x => { for (let i = 2; i * i <= x; i++) if (x % i === 0) return false; return true; };
  const frac = x => ((x - Math.floor(x)) * 4294967296) >>> 0;
  while (c < 64) { if (isPrime(n)) { if (c < 8) H[c] = frac(Math.pow(n, 1 / 2)); K[c] = frac(Math.pow(n, 1 / 3)); c++; } n++; }
  const bytes = [];
  for (let i = 0; i < ascii.length; i++) bytes.push(ascii.charCodeAt(i));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 255);
  const rotr = (x, r) => (x >>> r) | (x << (32 - r));
  for (let o = 0; o < bytes.length; o += 64) {
    const w = [];
    for (let i = 0; i < 16; i++) w[i] = (bytes[o+4*i] << 24) | (bytes[o+4*i+1] << 16) | (bytes[o+4*i+2] << 8) | bytes[o+4*i+3];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i-15], 7) ^ rotr(w[i-15], 18) ^ (w[i-15] >>> 3);
      const s1 = rotr(w[i-2], 17) ^ rotr(w[i-2], 19) ^ (w[i-2] >>> 10);
      w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0;
    }
    let [a, b, cc, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & cc) ^ (b & cc))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0;
    }
    [a, b, cc, d, e, f, g, h].forEach((v, i) => H[i] = (H[i] + v) | 0);
  }
  const out = [];
  H.forEach(v => { for (let i = 3; i >= 0; i--) out.push((v >>> (i * 8)) & 255); });
  return out;
}

function b64url(bytes) {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i+1] || 0) << 8) | (bytes[i+2] || 0);
    s += a[(n >> 18) & 63] + a[(n >> 12) & 63];
    if (i + 1 < bytes.length) s += a[(n >> 6) & 63];
    if (i + 2 < bytes.length) s += a[n & 63];
  }
  return s;
}

const CLIENT_ID = await readFile("volvo_client_id.txt");
const CLIENT_SECRET = await readFile("volvo_client_secret.txt");
const q = args.queryParameters || {};

if (q.error) {
  throw new Error("Volvo said: " + (q.error_description || q.error));
} else if (!q.code) {
  const verifier = (UUID.string() + UUID.string() + UUID.string()).replace(/-/g, "");
  const state = UUID.string();
  Keychain.set("volvo_pkce_verifier", verifier);
  Keychain.set("volvo_pkce_state", state);
  const url = AUTH + "/auth?response_type=code&response_mode=fragment"
    + "&client_id=" + encodeURIComponent(CLIENT_ID)
    + "&redirect_uri=" + encodeURIComponent(REDIRECT)
    + "&scope=" + encodeURIComponent(SCOPE)
    + "&state=" + state
    + "&code_challenge=" + b64url(sha256(verifier)) + "&code_challenge_method=S256"
    + "&prompt=login"; // always show the sign-in page, so "Remember me" can be ticked
  Safari.open(url);
} else {
  if (!Keychain.contains("volvo_pkce_verifier")) throw new Error("No saved verifier. Run VolvoLogin again.");
  if (q.state !== Keychain.get("volvo_pkce_state")) throw new Error("State mismatch. Run VolvoLogin again.");
  const r = new Request(AUTH + "/token");
  r.method = "POST";
  r.headers = {
    "Authorization": "Basic " + Data.fromString(CLIENT_ID + ":" + CLIENT_SECRET).toBase64String(),
    "Content-Type": "application/x-www-form-urlencoded"
  };
  r.body = "grant_type=authorization_code&code=" + encodeURIComponent(q.code)
    + "&redirect_uri=" + encodeURIComponent(REDIRECT)
    + "&code_verifier=" + Keychain.get("volvo_pkce_verifier");
  const res = await r.loadJSON();
  Keychain.remove("volvo_pkce_verifier");
  Keychain.remove("volvo_pkce_state");
  if (!res.refresh_token) throw new Error("Volvo said: " + (res.error_description || res.error || "no refresh token"));

  // Hand the refresh token to the Worker, which owns it from now on.
  const base = (await readFile("volvo_worker_url.txt")).replace(/\/+$/, "");
  const seed = new Request(base + "/seed");
  seed.method = "POST";
  seed.headers = { "x-app-key": await readFile("volvo_worker_key.txt"), "Content-Type": "application/json" };
  // refresh_expires_in and scope are only logged by the Worker, to see what kind of token Volvo gave.
  seed.body = JSON.stringify({ refresh_token: res.refresh_token, refresh_expires_in: res.refresh_expires_in, scope: res.scope });
  const s = await seed.loadJSON();
  if (!s.ok) throw new Error("Worker said: " + (s.error || "seed failed"));

  const n = new Notification();
  // With "Remember me" ticked Volvo gives a long-lived session (90-day window); without it, about an hour.
  const days = Math.round((res.refresh_expires_in || 0) / 86400);
  if (days >= 1) {
    n.title = "Volvo login done";
    n.body = "Remember me is on: stays logged in (" + days + "-day window, kept alive by the Worker).";
  } else {
    n.title = "Volvo login will expire soon";
    n.body = "\"Remember me\" wasn't ticked. Run VolvoLogin again and tick it on the Volvo sign-in page.";
  }
  await n.schedule();
}
Script.complete();
