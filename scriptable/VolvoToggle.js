// Tapped from VolvoWidget: locks if unlocked, asks before unlocking.
const fm = FileManager.iCloud();
const dir = fm.documentsDirectory();
async function readFile(name) {
  const p = fm.joinPath(dir, name);
  if (!fm.fileExists(p)) throw new Error("Missing " + name);
  await fm.downloadFileFromiCloud(p);
  return fm.readString(p).trim();
}
const base = (await readFile("volvo_worker_url.txt")).replace(/\/+$/, "");
const key = await readFile("volvo_worker_key.txt");

async function call(method, path) {
  const r = new Request(base + path);
  r.method = method;
  r.headers = { "x-app-key": key };
  const body = await r.loadJSON();
  if (body.error) throw new Error(body.error);
  return body;
}

const s = await call("GET", "/status");
let action = "lock";
if (s.locked === true) {
  const a = new Alert();
  a.title = "Unlock car?";
  a.message = s.battery != null ? "Battery " + Math.round(s.battery) + "%" : "";
  a.addDestructiveAction("Unlock");
  a.addCancelAction("Cancel");
  if ((await a.presentAlert()) === -1) { Script.complete(); return; }
  action = "unlock";
}

const res = await call("POST", "/" + action);
const n = new Notification();
n.title = "Volvo " + action;
n.body = res.status || "sent";
await n.schedule();
Script.complete();
