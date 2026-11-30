// Git as the source of truth for nametags.
// Repo layout:  <GIT_PATH>/<robloxUserId>.json   e.g. tags/338001.json
// File content: { "name": "slate", "config": { tagText, textColor, ... } }   (a bare config object also works)
const { GIT_REPO, GIT_BRANCH = "main", GIT_PATH = "tags", GITHUB_TOKEN } = process.env;
export const enabled = !!GIT_REPO;
export const info = () => ({ enabled, repo: GIT_REPO || null, branch: GIT_BRANCH, path: GIT_PATH, canWrite: !!GITHUB_TOKEN });

const prefix = GIT_PATH ? GIT_PATH.replace(/^\/|\/$/g, "") + "/" : "";
const re = new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\d+)\\.json$");
const API = `https://api.github.com/repos/${GIT_REPO}`;
const H = (extra = {}) => ({
  Accept: "application/vnd.github+json",
  "User-Agent": "slate-backend",
  ...(GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {}),
  ...extra,
});

const blobShas = {}; // userId -> blob sha of the file we last read
let treeEtag = null;
export const status = { lastSync: 0, lastError: null, files: 0 };

async function mapLimit(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

// Returns { changed: {uid: parsedJson}, removed: [uid] } or null when nothing changed.
export async function pull() {
  try {
    const r = await fetch(`${API}/git/trees/${encodeURIComponent(GIT_BRANCH)}?recursive=1`, {
      headers: H(treeEtag ? { "If-None-Match": treeEtag } : {}),
    });
    if (r.status === 304) { status.lastSync = Date.now(); status.lastError = null; return null; }
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 120)}`);
    treeEtag = r.headers.get("etag");
    const tree = (await r.json()).tree || [];

    const remote = {};
    for (const f of tree) {
      const m = f.type === "blob" && re.exec(f.path);
      if (m) remote[m[1]] = f.sha;
    }
    const toFetch = Object.keys(remote).filter((uid) => blobShas[uid] !== remote[uid]);
    const removed = Object.keys(blobShas).filter((uid) => !(uid in remote));

    const changed = {};
    await mapLimit(toFetch, 8, async (uid) => {
      const b = await fetch(`${API}/git/blobs/${remote[uid]}`, { headers: H({ Accept: "application/vnd.github.raw+json" }) });
      if (!b.ok) return;
      try { changed[uid] = JSON.parse(await b.text()); blobShas[uid] = remote[uid]; }
      catch { console.warn(`[git] ${uid}.json is not valid JSON, skipped`); }
    });
    removed.forEach((uid) => delete blobShas[uid]);

    status.lastSync = Date.now(); status.lastError = null; status.files = Object.keys(remote).length;
    return Object.keys(changed).length || removed.length ? { changed, removed } : null;
  } catch (e) {
    status.lastError = String(e.message || e);
    console.warn("[git] pull failed:", status.lastError);
    return null;
  }
}

async function fileSha(uid) {
  if (blobShas[uid]) return blobShas[uid];
  const r = await fetch(`${API}/contents/${prefix}${uid}.json?ref=${encodeURIComponent(GIT_BRANCH)}`, { headers: H() });
  return r.ok ? (await r.json()).sha : undefined;
}

export async function commitTag(uid, data, author) {
  if (!GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set, cannot commit");
  const body = {
    message: `nametag: update ${data.name || uid}${author ? ` (by ${author})` : ""}`,
    content: Buffer.from(JSON.stringify(data, null, 2) + "\n").toString("base64"),
    branch: GIT_BRANCH,
    sha: await fileSha(uid),
  };
  const r = await fetch(`${API}/contents/${prefix}${uid}.json`, { method: "PUT", headers: H({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Commit failed (${r.status}): ${(await r.text()).slice(0, 120)}`);
  blobShas[uid] = (await r.json()).content.sha;
  treeEtag = null;
}

export async function deleteTag(uid) {
  if (!GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set, cannot commit");
  const sha = await fileSha(uid);
  if (!sha) return;
  const r = await fetch(`${API}/contents/${prefix}${uid}.json`, {
    method: "DELETE", headers: H({ "Content-Type": "application/json" }),
    body: JSON.stringify({ message: `nametag: remove ${uid}`, sha, branch: GIT_BRANCH }),
  });
  if (!r.ok && r.status !== 404) throw new Error(`Delete failed (${r.status})`);
  delete blobShas[uid];
  treeEtag = null;
}
