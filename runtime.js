// GitHub stand-in for the claude.ai page runtime the board was written against (window.claude.use(...)):
// the same db API as local/runtime.js, backed by one file, data/db.json, in the public repo that serves this page
// (GitHub Pages). Reads need no sign-in. Writes go through the GitHub API with a fine-grained token that the owner
// pastes once on each device (kept in this browser's localStorage, sent only to api.github.com).
// No in-page Claude: questions and tickets go to the queue, and Claude answers them when told "处理制片台".
(() => {
  const CFG = window.BOARD_GITHUB; // { owner, repo, branch, path }
  const API = `https://api.github.com/repos/${CFG.owner}/${CFG.repo}/contents/${CFG.path}`;
  const TOKEN_KEY = "catcut-board-token";
  let DOCS = {}, sha = null, etag = null, loaded = false;
  const subs = new Set();
  const emit = () => subs.forEach((f) => { try { f(); } catch (e) { console.error(e); } });
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const status = (t) => { const s = document.getElementById("status"); if (s) s.textContent = t; };
  const token = () => localStorage.getItem(TOKEN_KEY) || "";
  const headers = (extra = {}) => ({ Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(token() ? { Authorization: "Bearer " + token() } : {}), ...extra });
  const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  const encode = (s) => { const b = new TextEncoder().encode(s); let out = ""; for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(out); };

  // first paint: the copy GitHub Pages serves (may be a few minutes old), then the live file from the API
  async function boot() {
    try { const r = await fetch(CFG.path + "?t=" + Date.now(), { cache: "no-store" }); if (r.ok) { DOCS = (await r.json()).docs || {}; loaded = true; emit(); } } catch {}
    await poll();
  }
  async function poll() {
    try {
      const r = await fetch(API + "?ref=" + CFG.branch, { headers: headers(etag ? { "If-None-Match": etag } : {}), cache: "no-store" });
      if (r.status === 304) return;
      if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); status("GitHub 令牌失效了，下次保存时会让你重新贴。"); return; }
      if (!r.ok) return;
      const j = await r.json(); etag = r.headers.get("ETag"); sha = j.sha;
      DOCS = JSON.parse(decode(j.content)).docs || {}; loaded = true; emit();
    } catch {}
  }
  setInterval(() => { if (!document.hidden) poll(); }, token() ? 20000 : 120000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

  function askToken() {
    const t = (prompt("要保存修改，需要贴一次 GitHub 令牌（只在这台设备上保存）：") || "").trim();
    if (t) localStorage.setItem(TOKEN_KEY, t);
    return !!t;
  }
  // writes are queued and applied to the latest file on GitHub, so two tabs or Claude's edits don't overwrite each other
  let chain = Promise.resolve();
  function write(op, path, data) {
    const run = async () => {
      if (!token() && !askToken()) { const e = new Error("no token"); e.code = "unavailable"; throw e; }
      for (let attempt = 0; attempt < 4; attempt++) {
        const g = await fetch(API + "?ref=" + CFG.branch, { headers: headers(), cache: "no-store" });
        if (g.status === 401) { localStorage.removeItem(TOKEN_KEY); if (!askToken()) break; continue; }
        if (!g.ok) break;
        const j = await g.json(); const docs = JSON.parse(decode(j.content)).docs || {};
        if (op === "set") docs[path] = data; else if (op === "update") docs[path] = { ...(docs[path] || {}), ...data }; else delete docs[path];
        const p = await fetch(API, { method: "PUT", headers: headers({ "Content-Type": "application/json" }),
          body: JSON.stringify({ message: `制片台：${op} ${path}`, content: encode(JSON.stringify({ docs }, null, 1) + "\n"), sha: j.sha, branch: CFG.branch }) });
        if (p.ok) { const pj = await p.json(); sha = pj.content?.sha || null; etag = null; DOCS = docs; emit(); return; }
        if (p.status === 401 || p.status === 403) { localStorage.removeItem(TOKEN_KEY); status("GitHub 令牌没有写入权限，请重新贴一个。"); if (!askToken()) break; continue; }
        if (p.status !== 409 && p.status !== 422) break; // 409/422: someone else wrote first, read again and retry
      }
      const e = new Error("write failed"); e.code = "unavailable"; poll(); throw e;
    };
    const p = chain.then(run, run); chain = p.catch(() => {}); return p;
  }

  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
  const snapDoc = (id, d) => ({ id, exists: !!d, data: () => clone(d), metadata: { fromCache: !loaded, hasPendingWrites: false } });
  const docRef = (p) => ({
    id: p.split("/").pop(), path: p,
    get: async () => snapDoc(p.split("/").pop(), DOCS[p]),
    set: async (d) => { DOCS[p] = clone(d); emit(); await write("set", p, clone(d)); },
    update: async (d) => { DOCS[p] = { ...(DOCS[p] || {}), ...clone(d) }; emit(); await write("update", p, clone(d)); },
    delete: async () => { delete DOCS[p]; emit(); await write("delete", p); },
    onSnapshot: (next) => { const f = () => next(snapDoc(p.split("/").pop(), DOCS[p])); subs.add(f); setTimeout(f, 0); return () => subs.delete(f); },
    collection: (c) => colRef(p + "/" + c),
  });
  const colRef = (c, ord = null, lim = 1e9, wh = []) => ({
    path: c,
    orderBy: (f, dir = "asc") => colRef(c, [f, dir], lim, wh),
    limit: (n) => colRef(c, ord, n, wh),
    where: (f, op, v) => colRef(c, ord, lim, [...wh, [f, op, v]]),
    doc: (id) => docRef(c + "/" + (id || newId())),
    add: async (d) => { const r = docRef(c + "/" + newId()); await r.set(d); return r; },
    onSnapshot: (next) => {
      const f = () => {
        const depth = c.split("/").length + 1;
        let list = Object.keys(DOCS).filter((k) => k.startsWith(c + "/") && k.split("/").length === depth).map((k) => snapDoc(k.split("/").pop(), DOCS[k]));
        for (const [fld, op, v] of wh) list = list.filter((s) => { const x = s.data()[fld]; return op === "==" || op === "eq" ? x === v : op === "!=" ? x !== v : op === "in" ? v.includes(x) : true; });
        if (ord) list.sort((a, b) => { const x = a.data()[ord[0]], y = b.data()[ord[0]]; return (x < y ? -1 : x > y ? 1 : 0) * (ord[1] === "desc" ? -1 : 1); });
        list = list.slice(0, lim);
        next({ docs: list, size: list.length, empty: !list.length, docChanges: () => [], metadata: { fromCache: !loaded } });
      };
      subs.add(f); setTimeout(f, 0); return () => subs.delete(f);
    },
  });
  const caps = {
    db: { doc: docRef, collection: (c) => colRef(c) },
    user: { can: async () => true, isOwner: async () => true },
    comments: null, sample: null,
  };
  const ready = boot();
  window.claude = { use: async (n) => { if (n === "db") await ready; return caps[n] ?? null; }, local: true };
})();
