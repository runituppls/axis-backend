# Slate backend

Plain Express server. No database — it stores two JSON files (`nametags.json`,
`blacklist.json`) and optionally mirrors them to a GitHub repo so they survive
a Railway redeploy.

## Run it locally first (recommended)

```
cd backend
npm install
cp .env.example .env     # then edit .env and set ADMIN_KEY
npm start
```

It should print `Slate backend listening on :3000`. Open
`http://localhost:3000` in a browser — you should see "Slate backend is
running."

## Deploy to Railway

I can't create the Railway project for you (it needs your login), but these
are the exact steps:

1. Go to railway.app, sign in, **New Project → Deploy from GitHub repo**.
2. Push this `backend/` folder to a GitHub repo first (see below) and point
   Railway at it.
3. In Railway's project settings → **Variables**, add:
   - `ADMIN_KEY` — pick a long random string, e.g. generate one with
     `openssl rand -hex 24`. Put the exact same value into the website's
     "Admin key" field when you use it.
   - (optional) `GITHUB_TOKEN`, `GITHUB_REPO`, `GITHUB_BRANCH`, `GITHUB_PATH`
     — see "Persisting to GitHub" below.
4. Railway auto-detects Node and runs `npm start`. It also sets `PORT` for
   you automatically — don't set that one yourself.
5. Once it's deployed, Railway gives you a public URL like
   `https://your-app.up.railway.app`. Put that in:
   - `unitags.lua` → the `BACKEND_URL` constant near the top
   - `tag.html` → it calls relative paths like `/api/...`, so either serve
     `tag.html` from the same Railway service (simplest — see below) or add
     the full backend URL in front of each `fetch`/`api()` call if you host
     the editor somewhere else.

### Pushing this folder to a new GitHub repo

```
cd backend
git init
git add .
git commit -m "Slate backend"
git branch -M main
git remote add origin https://github.com/yourname/your-repo.git
git push -u origin main
```
(Create the empty repo on github.com first, then run the above.)

### Persisting to GitHub (optional but recommended)

Without this, your nametags live only on Railway's disk and vanish on
redeploy. With it, every save/delete also commits a JSON file to a repo you
control, so you always have a backup and full history of changes.

1. On GitHub: **Settings → Developer settings → Fine-grained tokens → Generate
   new token**. Scope it to one repo (can be the same repo as the backend, or
   a separate private "slate-data" repo), permission **Contents: Read and
   write**.
2. Set `GITHUB_TOKEN` to that token, `GITHUB_REPO` to `yourname/your-repo`,
   and leave `GITHUB_BRANCH`/`GITHUB_PATH` as the defaults unless you want to
   change them.
3. Redeploy. The server pulls `data/nametags.json` and `data/blacklist.json`
   from that repo on boot if they exist, and pushes an update there on every
   save/delete.

### Serving the editor website from the same service

The simplest option: add this near the top of `server.js`, after
`app.use(express.json(...))`:

```js
app.use(express.static(path.join(__dirname, "public")));
```

Then copy `tag.html` into `backend/public/index.html`. Your Railway URL will
serve the editor directly, and its `fetch("/api/...")` calls will reach this
same server with no extra configuration.

## Endpoints

- `GET  /api/roblox/user?q=` — resolve a username or ID via Roblox's public API
- `GET  /api/nametags/:id` — one tag's full record (config + meta)
- `PUT  /api/nametags/:id` — save (needs `x-admin-key` header)
- `DELETE /api/nametags/:id` — delete (needs `x-admin-key` header)
- `GET  /api/nametags?q=` — search/list all tags
- `GET  /api/nametagconfig/:id` — just the config, this is what `unitags.lua` polls
- `GET  /api/blacklist/:id` — `{ blacklisted, reason }`
- `PUT  /api/blacklist/:id` / `DELETE /api/blacklist/:id` — manage (needs admin key)
- `POST /api/globalusers` — the script's heartbeat (`join`/`leave`)
- `GET  /api/globalusers` — current presence per server, used to know who else is running the script
- `GET  /api/git/status` — whether GitHub persistence is turned on
