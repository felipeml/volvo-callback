// Volvo widget: lock state, battery %, range, charge limit, charging.
// Home Screen small: green fill = battery %, solid dark up to the charge limit, hatched above it.
// Lock Screen: round, wide and inline layouts.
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

// ---- values ----
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const locked = data.locked;
const inUse = data.inUse === true;
const lockSymbol = inUse ? "car.fill" : locked === true ? "lock.fill" : locked === false ? "lock.open.fill" : "lock.trianglebadge.exclamationmark";
const stateText = inUse ? "In use" : locked === true ? "Locked" : locked === false ? "Unlocked" : "Lock unknown";
const battery = data.battery != null ? clamp(data.battery, 0, 100) : null;
const battText = battery != null ? Math.round(battery) + "%" : "--%";
const isMiles = /^mi/i.test(data.rangeUnit || "");
const rangeKm = data.range != null ? Math.ceil(isMiles ? data.range * 1.609344 : data.range) : null;
const rangeText = rangeKm != null ? rangeKm + " km" : null;
const target = data.chargeTarget != null ? clamp(data.chargeTarget, 0, 100) : 100;
const charging = data.charging === true;
const err = data.error || (data.errors && data.errors[0]);

function subtitle() {
  if (data.needsLogin) return "Volvo login expired · tap to log in";
  if (err) return err;
  if (charging) {
    const m = data.minutesToTarget;
    if (m != null && m > 0) {
      const h = Math.floor(m / 60), mm = Math.round(m % 60);
      return "Charging · " + (h ? h + "h " : "") + mm + "m to " + Math.round(target) + "%";
    }
    return "Charging";
  }
  // When the widget fetched the data. Volvo's own timestamps seem to mark when a value
  // last changed, so a parked car showed an old time even with fresh data.
  const f = new DateFormatter();
  f.dateFormat = "HH:mm";
  return "Checked " + f.string(new Date());
}

// ---- background: battery fill, charge limit, hatched remainder ----
function hex(h) { return [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)); }
function mix(a, b, t) {
  const A = hex(a), B = hex(b);
  return new Color("#" + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, "0")).join(""));
}

function background(pct, limit, isCharging) {
  const W = 340, H = 340;
  const ctx = new DrawContext();
  ctx.size = new Size(W, H);
  ctx.opaque = true;
  ctx.respectScreenScale = true;

  const fillX = W * pct / 100;
  const limitX = W * limit / 100;

  // Solid dark: empty part of the battery up to the charge limit.
  ctx.setFillColor(new Color("#1e1f1e"));
  ctx.fillRect(new Rect(0, 0, W, H));

  // Hatched: above the charge limit.
  if (limitX < W) {
    ctx.setFillColor(new Color("#2a2b2a"));
    ctx.fillRect(new Rect(limitX, 0, W - limitX, H));
    const path = new Path();
    for (let c = limitX; c < W + H; c += 14) {
      // "/" lines: x = c - y, clipped to limitX..W and 0..H
      const y0 = Math.max(0, c - W), y1 = Math.min(H, c - limitX);
      if (y0 < y1) { path.move(new Point(c - y0, y0)); path.addLine(new Point(c - y1, y1)); }
    }
    ctx.addPath(path);
    ctx.setStrokeColor(new Color("#4a4b4a"));
    ctx.setLineWidth(2);
    ctx.strokePath();
  }

  // Green fill, fading from deep green on the left to brighter at the battery edge.
  if (fillX > 0) {
    // Green normally, yellow at 20% or less, red at 5% or less.
    const palette = pct <= 5 ? ["#4a1c1c", "#8f3434", "#5a2121", "#b04545"]
      : pct <= 20 ? ["#4a3f17", "#8f7a2a", "#5a4d1c", "#b39a35"]
      : ["#1f3a29", "#3e6b4a", "#24452f", "#4f9a63"];
    const from = isCharging ? palette[2] : palette[0];
    const to = isCharging ? palette[3] : palette[1];
    const steps = Math.max(1, Math.ceil(fillX / 2));
    for (let i = 0; i < steps; i++) {
      const x = fillX * i / steps;
      ctx.setFillColor(mix(from, to, i / steps));
      ctx.fillRect(new Rect(x, 0, fillX / steps + 1, H));
    }
    // Soft top-to-bottom shade over the fill.
    for (let y = 0; y < H; y += 4) {
      ctx.setFillColor(new Color("#000000", 0.18 * (y / H)));
      ctx.fillRect(new Rect(0, y, fillX, 4));
    }
    if (isCharging) {
      ctx.setFillColor(new Color("#8ff0a8", 0.9));
      ctx.fillRect(new Rect(Math.max(0, fillX - 3), 0, 3, H));
    }
  }
  return ctx.getImage();
}

// ---- ring for the round Lock Screen widget (background image, ring on the edge) ----
function ringImage(pct) {
  // 100pt canvas, ring in the middle 76pt: iOS shows only the central ~78pt circle.
  const K = 6, CANVAS = 100 * K, S = 76 * K, o = (CANVAS - S) / 2, c = CANVAS / 2, lw = 6 * K, R = S / 2 - lw / 2;
  const ctx = new DrawContext();
  ctx.size = new Size(CANVAS, CANVAS);
  ctx.opaque = false;
  ctx.respectScreenScale = false;
  const white = Color.white();
  const arc = (from, to) => {
    const p = new Path(), n = Math.max(2, Math.ceil((to - from) * 360));
    for (let i = 0; i <= n; i++) {
      const a = -Math.PI / 2 + 2 * Math.PI * (from + (to - from) * i / n);
      const pt = new Point(c + R * Math.cos(a), c + R * Math.sin(a));
      i ? p.addLine(pt) : p.move(pt);
    }
    return p;
  };
  ctx.setLineWidth(lw);
  ctx.addPath(arc(0, 1));
  ctx.setStrokeColor(new Color("#ffffff", 0.3));
  ctx.strokePath();
  const f = Math.max(0, Math.min(1, pct / 100));
  if (f > 0) {
    ctx.addPath(arc(0, f));
    ctx.setStrokeColor(white);
    ctx.strokePath();
    ctx.setFillColor(white);
    for (const t of [0, f]) {
      const a = -Math.PI / 2 + 2 * Math.PI * t;
      ctx.fillEllipse(new Rect(c + R * Math.cos(a) - lw / 2, c + R * Math.sin(a) - lw / 2, lw, lw));
    }
  }
  return ctx.getImage();
}

// ---- layouts ----
const fam = config.widgetFamily;
const w = new ListWidget();
w.refreshAfterDate = new Date(Date.now() + 5 * 60 * 1000);

function centeredRow(build) { const r = w.addStack(); r.addSpacer(); build(r); r.addSpacer(); }

if (fam === "accessoryCircular") {
  // Ring = battery %, as a stack's background image (iOS ignores the widget's own
  // background on the Lock Screen, but not a stack's). Icon and range are native
  // symbol/text inside the stack, which iOS renders sharply.
  w.setPadding(-10, -10, -10, -10);
  const box = w.addStack();
  box.size = new Size(100, 100);
  box.backgroundImage = ringImage(battery ?? 0);
  box.layoutVertically();
  box.centerAlignContent();
  box.addSpacer();
  const row = (build) => { const r = box.addStack(); r.addSpacer(); build(r); r.addSpacer(); };
  row(r => {
    const i = r.addImage(SFSymbol.named(inUse ? "car.fill" : locked === false ? "lock.open.fill" : "lock.fill").image);
    i.imageSize = new Size(14, 14);
    i.tintColor = Color.white();
  });
  row(r => {
    const t = r.addText(rangeKm != null ? String(rangeKm) : "--");
    t.font = Font.boldSystemFont(rangeKm != null && rangeKm >= 1000 ? 16 : 20);
    t.minimumScaleFactor = 0.7;
    t.lineLimit = 1;
  });
  row(r => { const t = r.addText("km"); t.font = Font.semiboldSystemFont(9); });
  box.addSpacer();
} else if (fam === "accessoryRectangular") {
  const row = w.addStack();
  row.centerAlignContent();
  const icon = row.addImage(SFSymbol.named(lockSymbol).image);
  icon.imageSize = new Size(14, 14);
  row.addSpacer(6);
  const st = row.addText(stateText + (charging ? " · ⚡︎" : ""));
  st.font = Font.semiboldSystemFont(14);
  const b = w.addText(battText + (rangeText ? " · " + rangeText : ""));
  b.font = Font.systemFont(14);
  const sub = subtitle();
  if (sub) { const s = w.addText(sub); s.font = Font.systemFont(11); s.lineLimit = 1; s.textOpacity = 0.7; }
} else if (fam === "accessoryInline") {
  w.addText((charging ? "⚡︎ " : "") + stateText + " · " + battText + (rangeText ? " · " + rangeText : ""));
} else {
  // Home Screen, small
  w.backgroundImage = background(battery ?? 0, target, charging);
  w.setPadding(16, 16, 16, 16);
  const white = Color.white();

  const top = w.addStack();
  top.centerAlignContent();
  const li = top.addImage(SFSymbol.named(lockSymbol).image);
  li.tintColor = white;
  li.imageSize = new Size(16, 16);
  top.addSpacer(6);
  const st = top.addText(stateText);
  st.font = Font.mediumSystemFont(17);
  st.textColor = white;

  w.addSpacer(2);
  const sub = w.addText(subtitle());
  sub.font = Font.systemFont(13);
  sub.textColor = new Color("#ffffff", 0.6);
  sub.lineLimit = 2;

  w.addSpacer();

  const r1 = w.addText(rangeText || "-- km");
  r1.font = Font.systemFont(32);
  r1.textColor = white;
  r1.minimumScaleFactor = 0.7;
  r1.lineLimit = 1;

  const pctRow = w.addStack();
  pctRow.centerAlignContent();
  const p = pctRow.addText(battText);
  p.font = Font.systemFont(32);
  p.textColor = white;
  p.minimumScaleFactor = 0.7;
  p.lineLimit = 1;
  if (charging) {
    pctRow.addSpacer(4);
    const bolt = pctRow.addImage(SFSymbol.named("bolt.fill").image);
    bolt.tintColor = new Color("#8ff0a8");
    bolt.imageSize = new Size(20, 20);
  }
}

if (config.runsInWidget) Script.setWidget(w);
else if (data.needsLogin) {
  // Tapped while logged out: copy the debug info (why the login ended) instead of logging in.
  Pasteboard.copy("Fetched " + new Date().toLocaleString() + "\n" + JSON.stringify(data, null, 2));
  const a = new Alert();
  a.title = "Volvo login expired";
  a.message = "Debug info copied to the clipboard. Run VolvoLogin and tick \"Remember me\" on the Volvo sign-in page.";
  a.addAction("OK");
  await a.present();
}
else await w.presentSmall();
Script.complete();
