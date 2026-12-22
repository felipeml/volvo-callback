// One-time setup: run once in Scriptable, then delete.
// Writes the Worker URL and a new random APP_KEY to iCloud Drive/Scriptable,
// installs VolvoLogin, VolvoWidget and VolvoToggle from GitHub, and copies the APP_KEY to the clipboard.
const fm = FileManager.iCloud();
const dir = fm.documentsDirectory();

fm.writeString(fm.joinPath(dir, "volvo_worker_url.txt"), "https://volvo.felipeml93.workers.dev");

const keyPath = fm.joinPath(dir, "volvo_worker_key.txt");
let key;
if (fm.fileExists(keyPath)) {
  await fm.downloadFileFromiCloud(keyPath);
  key = fm.readString(keyPath).trim();
} else {
  key = (UUID.string() + UUID.string()).replace(/-/g, "");
  fm.writeString(keyPath, key);
}

// Ask GitHub for the latest commit once (1 API call, well under its hourly limit), then
// download files from that exact commit: those links are never served from an old cache.
let ref = "main";
try {
  const c = new Request("https://api.github.com/repos/felipeml/volvo-callback/commits/main");
  c.headers = { "Accept": "application/vnd.github.sha" };
  const sha = (await c.loadString()).trim();
  if (c.response.statusCode === 200 && /^[0-9a-f]{40}$/.test(sha)) ref = sha;
} catch (e) {}

for (const name of ["VolvoLogin", "VolvoAutoLogin", "VolvoWidget", "VolvoToggle", "VolvoDebug", "VolvoSetup"]) {
  const r = new Request("https://raw.githubusercontent.com/felipeml/volvo-callback/" + ref + "/scriptable/" + name + ".js");
  const src = await r.loadString();
  if (r.response.statusCode !== 200) throw new Error("Download failed for " + name + " (HTTP " + r.response.statusCode + ")");
  fm.writeString(fm.joinPath(dir, name + ".js"), src);
}

Pasteboard.copy(key);
const a = new Alert();
a.title = "Volvo setup done";
a.message = "Installed version " + ref.slice(0, 7) + ". APP_KEY copied to clipboard.";
await a.present();
Script.complete();
