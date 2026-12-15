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

for (const name of ["VolvoLogin", "VolvoWidget", "VolvoToggle", "VolvoDebug", "VolvoSetup"]) {
  // Plain file link (no hourly API limit); the changing ?t= stops a cached older copy.
  const r = new Request("https://raw.githubusercontent.com/felipeml/volvo-callback/main/scriptable/" + name + ".js?t=" + Date.now());
  const src = await r.loadString();
  if (r.response.statusCode !== 200) throw new Error("Download failed for " + name + " (HTTP " + r.response.statusCode + ")");
  fm.writeString(fm.joinPath(dir, name + ".js"), src);
}

Pasteboard.copy(key);
const a = new Alert();
a.title = "Volvo setup done";
a.message = "APP_KEY copied to clipboard. Paste it as the APP_KEY secret in Cloudflare.";
await a.present();
Script.complete();
