// Name this script exactly "VolvoAutoLogin" in Scriptable.
// Renews the Volvo login without showing anything, using the "Remember me" sign-in kept by
// Scriptable's own web view (it does not share Safari's).
// Shortcut parameter (or "Input Type: Text" in newer Scriptable versions):
//   "login"  shows Volvo's sign-in page. Do this once, and tick "Remember me".
//            Needs "Open When Run" on; the other modes don't.
//   "auto"   for automations: shows nothing and never notifies, whatever happens. If Volvo wants
//            the password again, the widget says the login expired.
//   "test"   like "auto", but signs in even if the last login is recent.
// Without a parameter: "login" when run in the app, "auto" otherwise.

const REDIRECT = "https://felipeml.github.io/volvo-callback/";
const AUTH = "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect";
const SCOPE = "openid conve:lock conve:unlock conve:lock_status conve:doors_status conve:engine_status energy:state:read";
const RENEW_AFTER_HOURS = 5; // Volvo ends a login after 12 hours
const TIMEOUT_MS = 25000;

// Depending on the Scriptable version, the action's text arrives in one or the other.
const param = String(args.shortcutParameter || (args.plainTexts || [])[0] || "").trim().toLowerCase();
const visible = param === "login" || (param !== "auto" && param !== "test" && config.runsInApp);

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

let CLIENT_ID, CLIENT_SECRET, WORKER, APP_KEY;
const sleep = ms => new Promise(done => Timer.schedule(ms, false, done));

// Hours since the last login, or Infinity if the login is gone.
async function loginAge() {
  const r = new Request(WORKER + "/status");
  r.headers = { "x-app-key": APP_KEY };
  const s = await r.loadJSON();
  if (s.needsLogin) return Infinity;
  const at = Date.parse((s.token && s.token.seededAt) || "");
  return at ? (Date.now() - at) / 3600000 : Infinity;
}

async function exchange(code, verifier) {
  const r = new Request(AUTH + "/token");
  r.method = "POST";
  r.headers = {
    "Authorization": "Basic " + Data.fromString(CLIENT_ID + ":" + CLIENT_SECRET).toBase64String(),
    "Content-Type": "application/x-www-form-urlencoded"
  };
  r.body = "grant_type=authorization_code&code=" + encodeURIComponent(code)
    + "&redirect_uri=" + encodeURIComponent(REDIRECT) + "&code_verifier=" + verifier;
  const t = await r.loadJSON();
  if (!t.refresh_token) throw new Error("Volvo said: " + (t.error_description || t.error || "no refresh token"));
  const seed = new Request(WORKER + "/seed");
  seed.method = "POST";
  seed.headers = { "x-app-key": APP_KEY, "Content-Type": "application/json" };
  seed.body = JSON.stringify({ refresh_token: t.refresh_token, refresh_expires_in: t.refresh_expires_in, scope: t.scope });
  const s = await seed.loadJSON();
  if (!s.ok) throw new Error("Worker said: " + (s.error || "seed failed"));
}

// Runs in Volvo's page: picks "Americas", and reports when the page needs a person.
const LOOK = `(function () {
  if (/access denied/i.test(document.title)) return "blocked";
  if (document.querySelector('input[type="password"]')) return "password";
  var b = document.getElementById("region-federated");
  if (b && !window.__picked) { window.__picked = true; b.click(); return "region"; }
  return "wait";
})()`;

async function signIn() {
  const verifier = (UUID.string() + UUID.string() + UUID.string()).replace(/-/g, "");
  const state = UUID.string();
  let answer = null;
  const wv = new WebView();
  // Catches Volvo's redirect back to us, so the callback page never loads or opens an app.
  wv.shouldAllowRequest = req => {
    if (!req.url.startsWith(REDIRECT)) return true;
    const p = {};
    for (const kv of req.url.slice(REDIRECT.length).replace(/^[?#]/, "").split("#")[0].split("&")) {
      const i = kv.indexOf("=");
      if (i > 0) p[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " "));
    }
    answer = p;
    return false;
  };
  // Not awaited: it can fail or never finish once the redirect above is stopped.
  wv.loadURL(AUTH + "/auth?response_type=code&response_mode=query"
    + "&client_id=" + encodeURIComponent(CLIENT_ID)
    + "&redirect_uri=" + encodeURIComponent(REDIRECT)
    + "&scope=" + encodeURIComponent(SCOPE)
    + "&state=" + state
    + "&code_challenge=" + b64url(sha256(verifier)) + "&code_challenge_method=S256").catch(() => {});

  let closed = false;
  const shown = visible ? wv.present(true).then(() => { closed = true; }) : null;
  const start = Date.now();
  while (!answer) {
    await sleep(500);
    if (answer) break;
    if (visible) {
      if (closed) return "Closed before signing in.";
      continue;
    }
    if (Date.now() - start > TIMEOUT_MS) return "Timed out.";
    let page = "wait";
    // Fails while a page is changing; just look again.
    try { page = await Promise.race([wv.evaluateJavaScript(LOOK), sleep(3000).then(() => "wait")]); } catch (e) {}
    if (page === "password") return "Volvo wants the password. Run it with \"login\".";
    if (page === "blocked") return "Volvo refused the page.";
  }

  if (answer.state !== state) throw new Error("State mismatch");
  if (!answer.code) throw new Error("Volvo said: " + (answer.error_description || answer.error || "no code"));
  await exchange(answer.code, verifier);
  if (visible) {
    wv.loadHTML("<meta name=viewport content='width=device-width'><h2 style='font-family:-apple-system;text-align:center;margin-top:40vh'>Done, you can close this</h2>").catch(() => {});
    await shown;
  }
  return "Signed in.";
}

let result;
try {
  CLIENT_ID = await readFile("volvo_client_id.txt");
  CLIENT_SECRET = await readFile("volvo_client_secret.txt");
  WORKER = (await readFile("volvo_worker_url.txt")).replace(/\/+$/, "");
  APP_KEY = await readFile("volvo_worker_key.txt");
  const age = visible || param === "test" ? Infinity : await loginAge();
  result = age < RENEW_AFTER_HOURS ? "Login is recent, nothing to do." : await signIn();
} catch (e) {
  if (visible) throw e;
  result = "Failed: " + e.message; // an uncaught error would make Shortcuts show a notification
}
console.log(result);
Script.setShortcutOutput(result);
Script.complete();
