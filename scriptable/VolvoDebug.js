// Shows the raw /status response from the Worker, with the timestamps Volvo's API reports.
const fm = FileManager.iCloud();
const dir = fm.documentsDirectory();
async function readFile(name) {
  const p = fm.joinPath(dir, name);
  await fm.downloadFileFromiCloud(p);
  return fm.readString(p).trim();
}
const base = (await readFile("volvo_worker_url.txt")).replace(/\/+$/, "");
const r = new Request(base + "/status");
r.headers = { "x-app-key": await readFile("volvo_worker_key.txt") };
const started = new Date();
const data = await r.loadJSON();
const lines = [
  "Fetched now: " + started.toLocaleTimeString(),
  "HTTP " + r.response.statusCode,
  "",
  JSON.stringify(data, null, 2),
];
Pasteboard.copy(lines.join("\n")); // also on the clipboard, ready to paste
await QuickLook.present(lines.join("\n"), true);
Script.complete();
