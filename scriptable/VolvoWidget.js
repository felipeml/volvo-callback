// Small home screen widget: lock state + battery %. Tap runs the VolvoToggle script.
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

const stateText = locked === true ? "Locked" : locked === false ? "Unlocked" : "Unknown";
const battText = data.battery != null ? Math.round(data.battery) + "%" : "--%";
// Always show km; convert if Volvo reports miles.
const isMiles = /^mi/i.test(data.rangeUnit || "");
const rangeText = data.range != null
  ? Math.round(isMiles ? data.range * 1.609344 : data.range) + " km"
  : null;
const err = data.error || (data.errors && data.errors[0]);
const fam = config.widgetFamily;

const w = new ListWidget();
w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);

if (fam === "accessoryCircular") {
  // Lock Screen, round: lock icon, battery %, range
  w.addAccessoryWidgetBackground = true;
  const centered = (build) => { const r = w.addStack(); r.addSpacer(); build(r); r.addSpacer(); };
  centered(r => { const i = r.addImage(SFSymbol.named(symbolName).image); i.imageSize = new Size(12, 12); });
  centered(r => { const t = r.addText(battText); t.font = Font.boldSystemFont(13); t.minimumScaleFactor = 0.6; });
  if (rangeText) {
    centered(r => { const t = r.addText(rangeText.replace(" ", "")); t.font = Font.systemFont(10); t.minimumScaleFactor = 0.6; });
  }
} else if (fam === "accessoryRectangular") {
  // Lock Screen, wide: icon + state, battery below
  const row = w.addStack();
  row.centerAlignContent();
  const icon = row.addImage(SFSymbol.named(symbolName).image);
  icon.imageSize = new Size(16, 16);
  row.addSpacer(6);
  const st = row.addText(stateText);
  st.font = Font.semiboldSystemFont(15);
  const b = w.addText(battText + (rangeText ? " · " + rangeText : ""));
  b.font = Font.systemFont(13);
  if (err) { const e = w.addText(err); e.font = Font.systemFont(10); e.lineLimit = 1; }
} else if (fam === "accessoryInline") {
  // Lock Screen, above the clock
  w.addText((locked === true ? "Locked" : locked === false ? "Unlocked" : "Volvo ?") + " · " + battText + (rangeText ? " · " + rangeText : ""));
} else {
  // Home Screen, small
  w.backgroundColor = new Color("#1c1c1e");
  const icon = w.addImage(SFSymbol.named(symbolName).image);
  icon.tintColor = color;
  icon.imageSize = new Size(34, 34);
  w.addSpacer(6);
  const state = w.addText(stateText);
  state.font = Font.semiboldSystemFont(16);
  state.textColor = color;
  const batt = w.addText(battText);
  batt.font = Font.boldSystemFont(28);
  batt.textColor = Color.white();
  if (rangeText) {
    const rg = w.addText(rangeText);
    rg.font = Font.semiboldSystemFont(14);
    rg.textColor = Color.lightGray();
  }
  w.addSpacer();
  const foot = w.addText(err ? err : "Updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
  foot.font = Font.systemFont(10);
  foot.textColor = Color.lightGray();
  foot.lineLimit = 2;
}

if (config.runsInWidget) Script.setWidget(w);
else await w.presentSmall();
Script.complete();
