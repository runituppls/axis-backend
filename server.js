// Slate backend — plain Express + JSON file storage, with an optional
// GitHub-backed persistence layer so your data survives Railway redeploys
// without needing a database.
//
// Env vars:
//   ADMIN_KEY      required. The editor sends this as x-admin-key to save/delete.
//   PORT           optional, Railway sets this for you.
//   GITHUB_TOKEN   optional. A fine-grained PAT with "contents: read/write" on one repo.
//   GITHUB_REPO    optional. "yourname/your-repo"
//   GITHUB_BRANCH  optional. defaults to "main"
//   GITHUB_PATH    optional. defaults to "data" (folder inside the repo to store JSON in)
//
// Without the GITHUB_* vars set, everything still works, it just stores data
// on local disk — which Railway wipes on redeploy. Set them up once you're
// ready to keep data permanently (see README.md).

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const DATA_DIR = path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_REPO = process.env.GITHUB_REPO || "";
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || "main";
const GITHUB_PATH = process.env.GITHUB_PATH || "data";
const GIT_ENABLED = Boolean(GITHUB_TOKEN && GITHUB_REPO);

// ---------- tiny JSON-file store, each file optionally mirrored to GitHub ----------
const files = {
  nametags: path.join(DATA_DIR, "nametags.json"), // { [userId]: { config, meta } }
  blacklist: path.join(DATA_DIR, "blacklist.json"), // { [userId]: { blacklisted, reason } }
};

function loadLocal(name) {
  try {
    return JSON.parse(fs.readFileSync(files[name], "utf8"));
  } catch {
    return {};
  }
}
function saveLocal(name, obj) {
  fs.writeFileSync(files[name], JSON.stringify(obj, null, 2));
}

async function githubGetSha(name) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_PATH}/${name}.json?ref=${GITHUB_BRANCH}`;
  const r = await fetch(url, { headers: ghHeaders() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub GET ${name} failed: ${r.status}`);
  const j = await r.json();
  return j.sha;
}
function ghHeaders() {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "slate-backend",
  };
}
async function githubPull(name) {
  if (!GIT_ENABLED) return null;
  try {
    const url = `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}/${GITHUB_PATH}/${name}.json`;
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}
async function githubPush(name, obj, message) {
  if (!GIT_ENABLED) return;
  const sha = await githubGetSha(name).catch(() => null);
  const body = {
    message: message || `update ${name}.json`,
    content: Buffer.from(JSON.stringify(obj, null, 2)).toString("base64"),
    branch: GITHUB_BRANCH,
  };
  if (sha) body.sha = sha;
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_PATH}/${name}.json`;
  const r = await fetch(url, { method: "PUT", headers: { ...ghHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) {
    const t = await r.text();
    console.error(`GitHub push for ${name} failed:`, r.status, t);
  }
}

// in-memory, seeded from GitHub (if configured) or local disk, mirrored to both on write
const store = { nametags: loadLocal("nametags"), blacklist: loadLocal("blacklist") };
(async () => {
  for (const name of Object.keys(store)) {
    const remote = await githubPull(name);
    if (remote) {
      store[name] = remote;
      saveLocal(name, remote);
      console.log(`Loaded ${name}.json from GitHub (${Object.keys(remote).length} entries)`);
    }
  }
})();

async function persist(name, message) {
  saveLocal(name, store[name]);
  await githubPush(name, store[name], message).catch((e) => console.error(e));
}

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) return res.status(500).json({ error: "Server has no ADMIN_KEY configured." });
  if (req.get("x-admin-key") !== ADMIN_KEY) return res.status(401).json({ error: "Bad admin key." });
  next();
}

// ---------- Roblox lookups (for the editor's "Load" button) ----------
app.get("/api/roblox/user", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Missing q" });
  try {
    let user;
    if (/^\d+$/.test(q)) {
      const r = await fetch(`https://users.roblox.com/v1/users/${q}`);
      if (!r.ok) throw new Error("User not found");
      user = await r.json();
    } else {
      const r = await fetch("https://users.roblox.com/v1/usernames/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usernames: [q], excludeBannedUsers: false }),
      });
      const j = await r.json();
      if (!j.data || !j.data[0]) throw new Error("User not found");
      user = j.data[0];
    }
    let avatar = "";
    try {
      const tr = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${user.id}&size=150x150&format=Png&isCircular=false`);
      const tj = await tr.json();
      avatar = tj.data?.[0]?.imageUrl || "";
    } catch {}
    res.json({ id: user.id, name: user.name, displayName: user.displayName || user.name, avatar });
  } catch (e) {
    res.status(404).json({ error: e.message || "Lookup failed" });
  }
});

// ---------- nametags CRUD (used by both the editor and the in-game script) ----------
app.get("/api/nametags/:id", (req, res) => {
  const entry = store.nametags[req.params.id];
  if (!entry) return res.status(404).json({ error: "No nametag" });
  res.json(entry);
});

// what the Lua script actually polls — just the config, no admin key needed, read-only
app.get("/api/nametagconfig/:id", (req, res) => {
  const entry = store.nametags[req.params.id];
  if (!entry) return res.status(404).json({ error: "No nametag" });
  res.json(entry.config);
});

app.put("/api/nametags/:id", requireAdmin, async (req, res) => {
  const { config, meta } = req.body || {};
  if (!config) return res.status(400).json({ error: "Missing config" });
  store.nametags[req.params.id] = { config, meta: meta || {} };
  await persist("nametags", `tag: ${req.params.id}`);
  res.json({ ok: true });
});

app.delete("/api/nametags/:id", requireAdmin, async (req, res) => {
  delete store.nametags[req.params.id];
  await persist("nametags", `delete tag: ${req.params.id}`);
  res.json({ ok: true });
});

app.get("/api/nametags", (req, res) => {
  const q = String(req.query.q || "").toLowerCase();
  const all = Object.entries(store.nametags).map(([id, v]) => ({
    id,
    title: v.config?.tagText || "",
    name: v.meta?.name || "",
    avatar: v.meta?.avatar || "",
  }));
  const filtered = q
    ? all.filter((t) => t.id.includes(q) || t.name.toLowerCase().includes(q) || t.title.toLowerCase().includes(q))
    : all;
  res.json({ total: all.length, tags: filtered });
});

// ---------- blacklist ----------
app.get("/api/blacklist/:id", (req, res) => {
  res.json(store.blacklist[req.params.id] || { blacklisted: false });
});
app.put("/api/blacklist/:id", requireAdmin, async (req, res) => {
  const { reason } = req.body || {};
  store.blacklist[req.params.id] = { blacklisted: true, reason: reason || "You are blacklisted." };
  await persist("blacklist", `blacklist: ${req.params.id}`);
  res.json({ ok: true });
});
app.delete("/api/blacklist/:id", requireAdmin, async (req, res) => {
  delete store.blacklist[req.params.id];
  await persist("blacklist", `unblacklist: ${req.params.id}`);
  res.json({ ok: true });
});

// ---------- presence ("who's running the script, in which server right now") ----------
// kept in memory only — this is just live presence, not something that needs git history
const PRESENCE_TTL_MS = 15000; // a client "joins" every POLL_INTERVAL (5s by default); drop it if it goes quiet
const presence = {}; // placeId -> jobId -> { [userId]: lastSeenMs }

app.post("/api/globalusers", (req, res) => {
  const { userId, placeId, jobId, action } = req.body || {};
  if (!userId) return res.status(400).json({ error: "Missing userId" });
  if (action === "leave") {
    for (const place of Object.values(presence)) {
      for (const server of Object.values(place)) delete server[String(userId)];
    }
    return res.json({ ok: true });
  }
  if (!placeId || !jobId) return res.status(400).json({ error: "Missing placeId/jobId" });
  presence[placeId] = presence[placeId] || {};
  presence[placeId][jobId] = presence[placeId][jobId] || {};
  presence[placeId][jobId][String(userId)] = Date.now();
  res.json({ ok: true });
});

app.get("/api/globalusers", (req, res) => {
  const now = Date.now();
  const servers = {};
  for (const [placeId, jobs] of Object.entries(presence)) {
    for (const [jobId, users] of Object.entries(jobs)) {
      const alive = Object.entries(users)
        .filter(([, seen]) => now - seen < PRESENCE_TTL_MS)
        .map(([uid]) => Number(uid));
      // prune stale entries as we go
      for (const [uid, seen] of Object.entries(users)) {
        if (now - seen >= PRESENCE_TTL_MS) delete users[uid];
      }
      if (alive.length) {
        servers[placeId] = servers[placeId] || {};
        servers[placeId][jobId] = alive;
      }
    }
  }
  res.json({ servers });
});

// ---------- status, for the editor's little "saves commit to X" note ----------
app.get("/api/git/status", (req, res) => {
  res.json({ enabled: GIT_ENABLED, repo: GITHUB_REPO, branch: GITHUB_BRANCH, canWrite: GIT_ENABLED });
});

app.get("/", (req, res) => res.send("Slate backend is running."));

app.listen(PORT, () => console.log(`Slate backend listening on :${PORT}`));
