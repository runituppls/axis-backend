import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
let sharp = null; // optional: if it fails to install, the server still starts
try { sharp = (await import("sharp")).default; } catch { console.warn("[img] sharp not available, images will not be converted"); }
import * as git from "./gitsync.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || ""; // set this in Railway variables
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data"); // point at a Railway volume, e.g. /data
const DB_FILE = path.join(DATA_DIR, "db.json");
const PRESENCE_TTL = 30_000; // Lua heartbeats every 5s

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- tiny JSON store ----------
let db = { tags: {}, blacklist: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) }; } catch {}
let saveTimer = null;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DB_FILE + ".tmp", JSON.stringify(db), (e) => {
      if (!e) fs.rename(DB_FILE + ".tmp", DB_FILE, () => {});
    });
  }, 200);
};

// presence: placeId -> jobId -> { userId: lastSeen }
const presence = {};
const prune = () => {
  const now = Date.now();
  for (const [pid, jobs] of Object.entries(presence)) {
    for (const [jid, users] of Object.entries(jobs)) {
      for (const [uid, t] of Object.entries(users)) if (now - t > PRESENCE_TTL) delete users[uid];
      if (!Object.keys(users).length) delete jobs[jid];
    }
    if (!Object.keys(jobs).length) delete presence[pid];
  }
};
setInterval(prune, 10_000);

// ---------- app ----------
const app = express();
app.use(express.json({ limit: "100kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, "public")));

const requireAdmin = (req, res, next) => {
  if (!ADMIN_KEY) return res.status(500).json({ error: "ADMIN_KEY is not set on the server" });
  if (req.get("x-admin-key") !== ADMIN_KEY) return res.status(401).json({ error: "Wrong admin key" });
  next();
};
const isId = (s) => /^\d{1,20}$/.test(s);

// ---- Roblox lookup (server side, Roblox blocks browser CORS) ----
async function lookupRoblox(q) {
  q = String(q || "").trim();
  if (!q) return null;
  let user;
  if (isId(q)) {
    const r = await fetch(`https://users.roblox.com/v1/users/${q}`);
    if (!r.ok) return null;
    user = await r.json();
  } else {
    const r = await fetch("https://users.roblox.com/v1/usernames/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usernames: [q], excludeBannedUsers: false }),
    });
    const j = await r.json();
    user = j.data?.[0];
    if (!user) return null;
  }
  let avatar = "";
  try {
    const t = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${user.id}&size=150x150&format=Png`);
    avatar = (await t.json()).data?.[0]?.imageUrl || "";
  } catch {}
  return { id: String(user.id), name: user.name, displayName: user.displayName || user.name, avatar };
}

app.get("/api/roblox/user", async (req, res) => {
  try {
    const u = await lookupRoblox(req.query.q);
    if (!u) return res.status(404).json({ error: "Player not found" });
    res.json({ ...u, hasTag: !!db.tags[u.id] });
  } catch (e) {
    res.status(502).json({ error: "Roblox lookup failed" });
  }
});

// ---- nametags ----
// Lua reads this one: returns ONLY the config so its change-detection stays stable.
app.get("/api/nametagconfig/:uid", (req, res) => {
  const t = db.tags[req.params.uid];
  if (!t) return res.status(404).json({ error: "No tag" });
  res.json(t.config);
});

app.get("/api/nametags", (req, res) => {
  const q = String(req.query.q || "").toLowerCase();
  const rows = Object.entries(db.tags)
    .map(([id, t]) => ({ id, name: t.name || "", displayName: t.displayName || "", avatar: t.avatar || "", title: t.config?.tagText || "", updatedAt: t.updatedAt || 0 }))
    .filter((r) => !q || [r.id, r.name, r.displayName, r.title].some((s) => String(s).toLowerCase().includes(q)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ total: Object.keys(db.tags).length, tags: rows });
});

app.get("/api/nametags/:uid", (req, res) => {
  const t = db.tags[req.params.uid];
  if (!t) return res.status(404).json({ error: "No tag" });
  res.json({ id: req.params.uid, ...t });
});

const clampRGB = (c, d) => Array.isArray(c) && c.length === 3 ? c.map((n) => Math.max(0, Math.min(255, Math.round(+n) || 0))) : d;
const num = (n, d, lo, hi) => (Number.isFinite(+n) ? Math.max(lo, Math.min(hi, +n)) : d);
const url = (s, d = "") => (typeof s === "string" && /^https?:\/\//.test(s) ? s.slice(0, 500) : d);

function sanitize(c = {}) {
  return {
    // fields the current Lua already understands
    tagText: String(c.tagText ?? "Magic User").slice(0, 24),
    textColor: clampRGB(c.textColor, [255, 255, 255]),
    strokeColor: clampRGB(c.strokeColor, [217, 73, 160]),
    bgStrokeThickness: num(c.bgStrokeThickness, 1.2, 0, 6),
    iconStrokeColor: clampRGB(c.iconStrokeColor, [217, 73, 160]),
    iconStrokeThickness: num(c.iconStrokeThickness, 1, 0, 6),
    backgroundImage: url(c.backgroundImage),
    iconImage: url(c.iconImage),
    // extra styling the editor stores (Lua can adopt these later)
    font: String(c.font || "GothamBold").slice(0, 40),
    textEffect: ["None", "Glow", "Shadow", "Outline"].includes(c.textEffect) ? c.textEffect : "None",
    shape: ["Pill", "Squircle", "Docked", "Chamfer", "Glass"].includes(c.shape) ? c.shape : "Pill",
    size: ["Small", "Medium", "Large"].includes(c.size) ? c.size : "Medium",
  };
}

app.put("/api/nametags/:uid", requireAdmin, async (req, res) => {
  const id = req.params.uid;
  if (!isId(id)) return res.status(400).json({ error: "Bad user id" });
  const prev = db.tags[id] || {};
  let { name, displayName, avatar } = { ...prev, ...(req.body.meta || {}) };
  if (!name) {
    try { const u = await lookupRoblox(id); if (u) ({ name, displayName, avatar } = u); } catch {}
  }
  const entry = { name, displayName, avatar, updatedAt: Date.now(), config: sanitize(req.body.config) };
  if (git.enabled) {
    try { await git.commitTag(id, { name, displayName, config: entry.config }); }
    catch (e) { return res.status(502).json({ error: e.message }); }
  }
  db.tags[id] = entry;
  save();
  res.json({ ok: true, id, ...db.tags[id] });
});

app.delete("/api/nametags/:uid", requireAdmin, async (req, res) => {
  if (git.enabled) {
    try { await git.deleteTag(req.params.uid); }
    catch (e) { return res.status(502).json({ error: e.message }); }
  }
  delete db.tags[req.params.uid];
  save();
  res.json({ ok: true });
});

// ---- public bulk lookup: everyone with a saved tag is visible, whether or not they run the script ----
// GET /api/tags?ids=1,2,3  ->  { tags: { "1": { v: <version>, config: {...} } } }
app.get("/api/tags", (req, res) => {
  const ids = String(req.query.ids || "").split(",").filter(isId).slice(0, 200);
  const tags = {};
  for (const id of ids) if (db.tags[id]) tags[id] = { v: db.tags[id].updatedAt || 0, config: db.tags[id].config };
  // which of these players are running the script right now (they get the default tag if they have no custom one)
  prune();
  const live = new Set();
  for (const jobs of Object.values(presence)) for (const users of Object.values(jobs)) for (const uid of Object.keys(users)) live.add(uid);
  res.set("Cache-Control", "no-store").json({ tags, active: ids.filter((id) => live.has(id)) });
});

// ---- image proxy: converts any image (webp, jpg, gif, avif...) to PNG so Roblox can display it ----
// Only URLs that are actually used by a saved nametag are allowed, so this is not an open proxy.
const imgCache = new Map(); // url -> Buffer
app.get("/api/img", async (req, res) => {
  const u = String(req.query.u || "");
  const allowed = new Set();
  for (const t of Object.values(db.tags)) { allowed.add(t.config?.backgroundImage); allowed.add(t.config?.iconImage); }
  if (!u || !allowed.has(u)) return res.status(403).json({ error: "Image is not used by any nametag" });
  try {
    let png = imgCache.get(u);
    if (!png) {
      const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok) throw new Error("fetch " + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 10 * 1024 * 1024) throw new Error("too large");
      if (sharp) {
        png = await sharp(buf).resize({ width: 512, height: 512, fit: "inside", withoutEnlargement: true }).png().toBuffer();
      } else if (buf.subarray(0, 4).toString("latin1") === "\x89PNG" || buf[0] === 0xff) {
        png = buf; // already PNG/JPEG, pass through
      } else throw new Error("unsupported image type (converter unavailable)");
      if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value);
      imgCache.set(u, png);
    }
    res.set({ "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" }).send(png);
  } catch (e) {
    console.warn("[img] failed", u, e.message);
    res.status(502).json({ error: "Could not load image: " + e.message });
  }
});

// ---- blacklist (Lua checks this on load) ----
app.get("/api/blacklist/:uid", (req, res) => {
  const b = db.blacklist[req.params.uid];
  res.json(b ? { blacklisted: true, reason: b.reason } : { blacklisted: false });
});
app.put("/api/blacklist/:uid", requireAdmin, (req, res) => {
  db.blacklist[req.params.uid] = { reason: String(req.body.reason || "You are blacklisted.").slice(0, 200), at: Date.now() };
  save();
  res.json({ ok: true });
});
app.delete("/api/blacklist/:uid", requireAdmin, (req, res) => {
  delete db.blacklist[req.params.uid];
  save();
  res.json({ ok: true });
});

// ---- presence (who is running the script, per server) ----
app.get("/api/globalusers", (req, res) => {
  prune();
  const servers = {};
  for (const [pid, jobs] of Object.entries(presence)) {
    servers[pid] = {};
    for (const [jid, users] of Object.entries(jobs)) servers[pid][jid] = Object.keys(users);
  }
  res.json({ servers });
});

app.post("/api/globalusers", (req, res) => {
  const { userId, placeId, jobId, action } = req.body || {};
  const uid = String(userId || "");
  if (!isId(uid)) return res.status(400).json({ error: "Bad userId" });
  if (action === "leave") {
    for (const jobs of Object.values(presence)) for (const users of Object.values(jobs)) delete users[uid];
    prune();
    return res.json({ ok: true });
  }
  const pid = String(placeId || "unknown"), jid = String(jobId || "unknown");
  // a user is only ever in one server
  for (const jobs of Object.values(presence)) for (const users of Object.values(jobs)) delete users[uid];
  ((presence[pid] ||= {})[jid] ||= {})[uid] = Date.now();
  res.json({ ok: true });
});

// ---- git sync ----
async function applyPull() {
  const res = await git.pull();
  if (!res) return 0;
  for (const [uid, raw] of Object.entries(res.changed)) {
    const prev = db.tags[uid] || {};
    db.tags[uid] = {
      name: raw.name || prev.name || "", displayName: raw.displayName || prev.displayName || "", avatar: prev.avatar || "",
      updatedAt: Date.now(), config: sanitize(raw.config ?? raw),
    };
  }
  for (const uid of res.removed) delete db.tags[uid];
  save();
  fillMissingProfiles().catch(() => {});
  return Object.keys(res.changed).length + res.removed.length;
}

// Fill in usernames and avatars for tags that came from git without them.
async function fillMissingProfiles() {
  const need = Object.entries(db.tags).filter(([, t]) => !t.name || !t.avatar).map(([id]) => id);
  for (let i = 0; i < need.length; i += 100) {
    const ids = need.slice(i, i + 100);
    const [u, t] = await Promise.all([
      fetch("https://users.roblox.com/v1/users", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userIds: ids.map(Number), excludeBannedUsers: false }) }).then((r) => r.json()),
      fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${ids.join(",")}&size=150x150&format=Png`).then((r) => r.json()),
    ]);
    for (const x of u.data || []) if (db.tags[x.id]) { db.tags[x.id].name ||= x.name; db.tags[x.id].displayName ||= x.displayName; }
    for (const x of t.data || []) if (db.tags[x.targetId]) db.tags[x.targetId].avatar ||= x.imageUrl || "";
  }
  save();
}

app.get("/api/git/status", (_, res) => res.json({ ...git.info(), ...git.status }));
app.post("/api/git/sync", requireAdmin, async (_, res) => res.json({ updated: await applyPull(), ...git.status }));

// GitHub webhook: Settings -> Webhooks, payload URL <your-domain>/api/git/webhook, content type application/json, same secret as GIT_WEBHOOK_SECRET
app.post("/api/git/webhook", async (req, res) => {
  const secret = process.env.GIT_WEBHOOK_SECRET;
  if (!secret) return res.status(500).json({ error: "GIT_WEBHOOK_SECRET is not set" });
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex");
  const got = req.get("x-hub-signature-256") || "";
  if (got.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(sig))) return res.status(401).json({ error: "Bad signature" });
  if (req.get("x-github-event") === "ping") return res.json({ ok: true });
  res.json({ ok: true, updated: await applyPull() });
});

if (git.enabled) {
  applyPull().then((n) => console.log(`[git] initial sync, ${n} change(s)`));
  setInterval(applyPull, (+process.env.GIT_POLL_SECONDS || 60) * 1000);
}

const VERSION = "v5-public-tags";
app.get("/health", (_, res) => res.send("ok " + VERSION));
app.listen(PORT, () => console.log(`slate backend ${VERSION} on :${PORT}`));
