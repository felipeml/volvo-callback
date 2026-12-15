// Small home screen widget: lock state + battery %. Tap runs the VolvoToggle shortcut.
// Needs in iCloud Drive/Scriptable: volvo_worker_url.txt, volvo_worker_key.txt

const fm = FileManager.iCloud();
const dir = fm.documentsDirectory();
async function readFile(name) {
  const p = fm.joinPath(dir, name);
  if (!fm.fileExists(p)) throw new Error("Missing " + name);
  await fm.downloadFileFromiCloud(p);
  return fm.readString(p).trim();
}

let data;
try {
  const base = (await readFile("volvo_worker_url.txt")).replace(/\/+$/, "");
  const r = new Request(base + "/status");
  r.headers = { "x-app-key": await readFile("volvo_worker_key.txt") };
  data = await r.loadJSON();
} catch (e) {
  data = { error: e.message };
}

const locked = data.locked;
const color = locked === true ? Color.green() : locked === false ? Color.red() : Color.gray();
const symbolName = locked === true ? "lock.fill" : locked === false ? "lock.open.fill" : "questionmark.circle";

const w = new ListWidget();
w.backgroundColor = new Color("#1c1c1e");
w.url = "shortcuts://run-shortcut?name=VolvoToggle";
w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);

const icon = w.addImage(SFSymbol.named(symbolName).image);
icon.tintColor = color;
icon.imageSize = new Size(34, 34);
w.addSpacer(6);

const state = w.addText(locked === true ? "Locked" : locked === false ? "Unlocked" : "Unknown");
state.font = Font.semiboldSystemFont(16);
state.textColor = color;

const batt = w.addText(data.battery != null ? Math.round(data.battery) + "%" : "--%");
batt.font = Font.boldSystemFont(28);
batt.textColor = Color.white();

w.addSpacer();
const err = data.error || (data.errors && data.errors[0]);
const foot = w.addText(err ? err : "Updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
foot.font = Font.systemFont(10);
foot.textColor = Color.lightGray();
foot.lineLimit = 2;

if (config.runsInWidget) Script.setWidget(w);
else await w.presentSmall();
Script.complete();
