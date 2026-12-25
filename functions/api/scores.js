/* Volatile Void's leaderboard and player accounts, at /api/scores.
 *
 * V2.238: runs belong to accounts. A player signs in with a name and a
 * password; the name is the one shown on the board, and only a signed-in
 * player can put a run on it. Recovery codes are gone, and so is the old
 * board: it was wiped when accounts arrived (Kyle's call, Dec 2026).
 *
 * Kept in a D1 database bound as DB. worker/index.js hands /api/scores here.
 *
 * Passwords are never stored. Each is run through PBKDF2-SHA256 with its own
 * random salt, and only the result is kept. The iteration count is held down
 * by the Workers Free plan, which allows 10 ms of CPU a request; to make up
 * for that, a secret PEPPER can be set on the Worker (Settings > Variables
 * and Secrets), and then a copy of the database alone is not enough to try
 * guesses against. Accounts made before the pepper was set move onto it the
 * next time they sign in.
 *
 * Everything that reaches this file comes off the public internet, so none of
 * it is trusted. */

const MAX_ROWS = 200;
const NAME_MIN = 2, NAME_MAX = 14;
const PASS_MIN = 6, PASS_MAX = 64;
const ITER = 20000;
/* Eight wrong passwords in a row locks the account for a quarter of an hour. */
const FAIL_MAX = 8, LOCK_MS = 15 * 60 * 1000;

/* FAE is one player's own hull and SABLE another's. Each has to be listed or
 * the server quietly turns their runs BLUE on the board. */
const SHIPS = ["YELLOW", "BLUE", "RED", "GREEN", "ORANGE", "PURPLE", "FAE", "SABLE"];

/* A personal hull (accounts.hull) and admin (accounts.admin) are set on an
 * account by hand, in the D1 console. V3.8: the old hand-over from a saved
 * recovery code is gone - codes were saved under the game's old address, so
 * no device could still send one. */

/* The board answers any page that asks - the game on its own site, its
 * itch.io page (served from itch's CDN in a frame), a preview. Sign-in rides
 * in the request body, not a cookie, so an open answer gives nothing away. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}
const fail = (error, status = 200) => json({ ok: false, error }, status);

/* ---- the tables, made on first use so setting up needs no console step ----
 * The recovery-code board's tables are dropped: the board was wiped when
 * accounts arrived. */
let ready = null;
function setup(db) {
  if (!ready) {
    ready = db.batch([
      db.prepare("DROP TABLE IF EXISTS rows"),
      db.prepare("DROP TABLE IF EXISTS players"),
      db.prepare("DROP TABLE IF EXISTS meta"),
      db.prepare(`CREATE TABLE IF NOT EXISTS accounts (
        uid TEXT PRIMARY KEY, ukey TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        pub TEXT NOT NULL, algo TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
        hull TEXT, admin INTEGER NOT NULL DEFAULT 0,
        fails INTEGER NOT NULL DEFAULT 0, lockt INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
        th TEXT PRIMARY KEY, uid TEXT NOT NULL, created INTEGER NOT NULL)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS runs (
        major TEXT NOT NULL, uid TEXT NOT NULL, kills INTEGER NOT NULL, time INTEGER NOT NULL,
        ship TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (major, uid))`),
      /* V3.28: what an account has unlocked, kept with the account */
      db.prepare(`CREATE TABLE IF NOT EXISTS progress (
        uid TEXT PRIMARY KEY, seen TEXT NOT NULL, at INTEGER NOT NULL)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS progress2 (
        uid TEXT PRIMARY KEY, seen TEXT NOT NULL, at INTEGER NOT NULL)`),
      /* V3.30: gold. Every run's gold is its own row, under an id the game
       makes for that run, so a run sent twice - a retry, or two devices that
       both held it - is stored once. Purchases are a set of keys. */
      db.prepare(`CREATE TABLE IF NOT EXISTS gold_runs (
        uid TEXT NOT NULL, rid TEXT NOT NULL, g INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, rid))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS gold_buys (
        uid TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, k))`),
      /* V3.33: everyone started again from scratch - fresh gold, purchases
       * and first kills, and each run's unlock counts. An old copy of the
       * game still calling "wallet" only touches the old tables above. */
      db.prepare(`CREATE TABLE IF NOT EXISTS w2_gold (
        uid TEXT NOT NULL, rid TEXT NOT NULL, g INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, rid))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS w2_stats (
        uid TEXT NOT NULL, rid TEXT NOT NULL, s TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, rid))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS w2_buys (
        uid TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, k))`),
      /* V3.48: everyone started again for the buy system. An old copy of
       * the game still calling "wallet2" only touches the w2 tables. */
      db.prepare(`CREATE TABLE IF NOT EXISTS w3_gold (
        uid TEXT NOT NULL, rid TEXT NOT NULL, g INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, rid))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS w3_stats (
        uid TEXT NOT NULL, rid TEXT NOT NULL, s TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (uid, rid))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS w3_buys (
        uid TEXT NOT NULL, k TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, k))`),
    ]).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/* ---- cleaning what comes in ---- */
/* The same characters the game's pixel font can draw, runs of spaces closed
 * up so two names cannot differ by a gap nobody can see. */
function cleanName(v) {
  return String(v ?? "").toUpperCase().replace(/[^A-Z0-9 .-]/g, "").replace(/ +/g, " ").trim().slice(0, NAME_MAX);
}
function nameOk(n) {
  return n.length >= NAME_MIN && /[A-Z0-9]/.test(n) && n !== "ANON" && n !== "YOU";
}
function passOk(p) {
  return typeof p === "string" && p.length >= PASS_MIN && p.length <= PASS_MAX;
}
function cleanInt(v, lo, hi) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) return null;
  return n;
}
function cleanMajor(v) {
  const s = String(v ?? "1").replace(/[^0-9]/g, "");
  return s.slice(0, 4) || "1";
}
/* V3.49: the ship as well as the hull - "BLUE", or "BLUE:MISSILE" for any
 * ship but the first. An unknown ship is dropped and the hull kept. */
const SHIP_TYPES = ["SHOTGUN", "MISSILE", "SNIPER", "LASER", "PILLAR", "GAS"];
function cleanShip(v, acct) {
  const raw = String(v);
  const i = raw.indexOf(":");
  let s = i >= 0 ? raw.slice(0, i) : raw;
  const t = i >= 0 ? raw.slice(i + 1) : "";
  if (!SHIPS.includes(s)) s = "BLUE";
  /* a personal hull only on the account it belongs to */
  if ((s === "FAE" || s === "SABLE") && (!acct || acct.hull !== s)) s = "BLUE";
  return SHIP_TYPES.includes(t) ? s + ":" + t : s;
}

/* ---- bytes ---- */
const te = new TextEncoder();
function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function unhex(s) {
  const a = new Uint8Array(s.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(s.substr(i * 2, 2), 16);
  return a;
}
function randHex(n) {
  return hex(crypto.getRandomValues(new Uint8Array(n)));
}
async function sha(v) {
  return hex(await crypto.subtle.digest("SHA-256", te.encode(v)));
}
/* equal-length hex, compared without stopping at the first difference */
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* ---- passwords ----
 * algo records how a hash was made, so the method can change without anyone
 * being locked out: "pb:<iterations>" plain, "pbp:<iterations>" peppered. */
async function derive(pass, saltHex, iter, pepper) {
  let material = te.encode(pass);
  if (pepper) {
    const k = await crypto.subtle.importKey("raw", te.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    material = new Uint8Array(await crypto.subtle.sign("HMAC", k, material));
  }
  const key = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations: iter }, key, 256);
  return hex(bits);
}
async function makeHash(pass, env) {
  const salt = randHex(16), pep = env.PEPPER || "";
  return { algo: (pep ? "pbp:" : "pb:") + ITER, salt, hash: await derive(pass, salt, ITER, pep) };
}
/* true, false, or null when it cannot be checked at all: a peppered hash
 * with no pepper on the Worker. That is the server's fault, not the
 * player's, so it must never count as a wrong password or lock anyone out. */
async function checkHash(pass, a, env) {
  const [kind, it] = String(a.algo).split(":");
  const iter = cleanInt(it, 1000, 100000);
  if (!iter || (kind !== "pb" && kind !== "pbp")) return false;
  if (kind === "pbp" && !env.PEPPER) return null;
  return same(await derive(pass, a.salt, iter, kind === "pbp" ? env.PEPPER : ""), a.hash);
}
/* signed in with a hash from an older method: store it the current way */
function stale(a, env) {
  return a.algo !== (env.PEPPER ? "pbp:" : "pb:") + ITER;
}

/* ---- sessions ----
 * The game keeps a random token; the server keeps only its SHA-256. */
async function newSession(db, uid) {
  const token = randHex(32);
  await db.prepare("INSERT INTO sessions (th, uid, created) VALUES (?, ?, ?)")
    .bind(await sha(token), uid, Date.now()).run();
  return token;
}
async function whoIs(db, token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  return db.prepare("SELECT a.* FROM sessions s JOIN accounts a ON a.uid = s.uid WHERE s.th = ?")
    .bind(await sha(token)).first();
}
/* An Opposition Index entry: an alien's key, or b: and a boss's name. */
const MAX_SEEN = 300;
function seenKeyOk(k) {
  return typeof k === "string" && /^(b:)?[A-Za-z0-9 '_-]{1,40}$/.test(k);
}
/* V3.30: gold. A run id is what the game makes when a run ends; a purchase
 * key is a ship upgrade, a cosmetic or a boss's first kill. */
const GOLD_RUN_MAX = 2_000_000, GOLD_RUNS_PER_CALL = 200, MAX_BUYS = 300;
function ridOk(r) { return typeof r === "string" && /^[a-z0-9]{8,32}$/.test(r); }
/* V3.33: one run's unlock counts - a few dozen short keys. Keys starting
 * with x are the best a single run managed, and are kept as the highest;
 * every other key is a running total, and adds up. */
const STAT_KEYS_MAX = 48, STAT_MAX = 100_000_000;
function cleanStats(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const out = {};
  let n = 0;
  for (const k of Object.keys(o)) {
    if (n >= STAT_KEYS_MAX) break;
    if (!/^[a-z]{1,8}$/.test(k)) continue;
    const v = cleanInt(o[k], 0, STAT_MAX);
    if (v === null || v === 0) continue;
    out[k] = v; n++;
  }
  return out;
}
function buyKeyOk(k) { return typeof k === "string" && /^[a-z0-9]{1,6}(:[A-Z0-9 '_-]{1,24})?$/.test(k); }
function me(a) {
  return { name: a.name, h: a.pub, hull: a.hull || "", admin: !!a.admin };
}

/* ---- the board ---- */
function better(next, prev) {
  if (!prev) return true;
  return next.kills > prev.kills || (next.kills === prev.kills && next.time > prev.time);
}
async function readBoard(db, major) {
  const { results } = await db.prepare(
    `SELECT r.kills, r.time, r.ship, r.at, a.name, a.pub FROM runs r JOIN accounts a ON a.uid = r.uid
     WHERE r.major = ? ORDER BY r.kills DESC, r.time DESC, r.at ASC LIMIT ?`).bind(major, MAX_ROWS).all();
  return (results || []).map((d) => ({ name: d.name, kills: d.kills, time: d.time, ship: d.ship, at: d.at, h: d.pub }));
}

/* ---- the routes ---- */
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!env.DB) return fail("no database bound", 500);
  const db = env.DB;
  try { await setup(db); } catch (err) {
    console.error("setup failed", err);
    return fail("setup failed", 500);
  }
  const url = new URL(request.url);

  if (request.method === "GET") {
    try {
      return json({ ok: true, rows: await readBoard(db, cleanMajor(url.searchParams.get("v"))) });
    } catch (err) {
      console.error("board read failed", err);
      return fail("read failed", 500);
    }
  }
  if (request.method !== "POST") return fail("method", 405);

  let body;
  try { body = await request.json(); } catch { return fail("bad json", 400); }
  if (!body || typeof body !== "object") return fail("bad json", 400);
  const op = String(body.op ?? "");

  try {
    /* ---- a new account ---- */
    if (op === "register") {
      const name = cleanName(body.name);
      if (!nameOk(name)) return fail("bad name");
      if (!passOk(body.pass)) return fail("bad pass");
      const ukey = name;
      if (await db.prepare("SELECT 1 FROM accounts WHERE ukey = ?").bind(ukey).first()) return fail("taken");
      const h = await makeHash(body.pass, env), uid = randHex(16);
      try {
        await db.prepare(`INSERT INTO accounts (uid, ukey, name, pub, algo, salt, hash, created)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(uid, ukey, name, randHex(8), h.algo, h.salt, h.hash, Date.now()).run();
      } catch {
        return fail("taken");                     /* lost a race for the name */
      }
      const a = await db.prepare("SELECT * FROM accounts WHERE uid = ?").bind(uid).first();
      return json({ ok: true, token: await newSession(db, uid), me: me(a) });
    }

    /* ---- signing in ---- */
    if (op === "login") {
      const name = cleanName(body.name);
      const a = name ? await db.prepare("SELECT * FROM accounts WHERE ukey = ?").bind(name).first() : null;
      if (!a) return fail("no such player");
      const now = Date.now();
      if (a.lockt > now) return json({ ok: false, error: "locked", mins: Math.ceil((a.lockt - now) / 60000) });
      const good = passOk(body.pass) ? await checkHash(body.pass, a, env) : false;
      if (good === null) { console.error("PEPPER is missing"); return fail("server error", 503); }
      if (!good) {
        const fails = a.fails + 1;
        if (fails >= FAIL_MAX)
          await db.prepare("UPDATE accounts SET fails = 0, lockt = ? WHERE uid = ?").bind(now + LOCK_MS, a.uid).run();
        else await db.prepare("UPDATE accounts SET fails = ? WHERE uid = ?").bind(fails, a.uid).run();
        return json({ ok: false, error: "wrong password", left: fails >= FAIL_MAX ? 0 : FAIL_MAX - fails });
      }
      if (a.fails || a.lockt) await db.prepare("UPDATE accounts SET fails = 0, lockt = 0 WHERE uid = ?").bind(a.uid).run();
      if (stale(a, env)) {
        const h = await makeHash(body.pass, env);
        await db.prepare("UPDATE accounts SET algo = ?, salt = ?, hash = ? WHERE uid = ?")
          .bind(h.algo, h.salt, h.hash, a.uid).run();
      }
      return json({ ok: true, token: await newSession(db, a.uid), me: me(a) });
    }

    /* Everything below needs a signed-in player. */
    const a = await whoIs(db, body.token);
    if (!a) return fail("signed out");

    if (op === "me") return json({ ok: true, me: me(a) });

    /* ---- a new name (V3.8): the board shows it at once, since rows carry
     * the account, not a copy of the name. The old one is free again. ---- */
    if (op === "rename") {
      const name = cleanName(body.name);
      if (!nameOk(name)) return fail("bad name");
      if (name === a.ukey) return json({ ok: true, me: me(a) });
      if (await db.prepare("SELECT 1 FROM accounts WHERE ukey = ?").bind(name).first()) return fail("taken");
      try {
        await db.prepare("UPDATE accounts SET ukey = ?, name = ? WHERE uid = ?").bind(name, name, a.uid).run();
      } catch {
        return fail("taken");                     /* lost a race for the name */
      }
      return json({ ok: true, me: me({ ...a, ukey: name, name }) });
    }

    /* ---- V3.28: progress that follows the account ----
     * It only ever grows. What a device sends is ADDED to what is stored and
     * never replaces it, so a device that has less - a new phone, a browser
     * that cleared its storage, a PC that has never been played on - cannot
     * take anything away, and every device gets back the full set. Today that
     * is the Opposition Index: every alien and boss this account has met. */
    /* V3.33: everyone starts the Index again with the elemental aliens and
     * bosses. New games use progress2, a fresh table; an old copy of the
     * game still calling "progress" only touches the old one, so it can
     * never bring old sightings back. */
    if (op === "progress" || op === "progress2") {
      const tbl = op === "progress2" ? "progress2" : "progress";
      const prev = await db.prepare(`SELECT seen FROM ${tbl} WHERE uid = ?`).bind(a.uid).first();
      let seen = {};
      try { seen = JSON.parse((prev && prev.seen) || "{}") || {}; } catch { seen = {}; }
      if (typeof seen !== "object" || Array.isArray(seen)) seen = {};
      const inc = body.seen && typeof body.seen === "object" && !Array.isArray(body.seen) ? body.seen : {};
      let have = Object.keys(seen).length, added = 0;
      for (const k of Object.keys(inc)) {
        if (have >= MAX_SEEN) break;
        if (!seenKeyOk(k) || seen[k]) continue;
        seen[k] = 1; have++; added++;
      }
      if (added) {
        await db.prepare(`INSERT OR REPLACE INTO ${tbl} (uid, seen, at) VALUES (?, ?, ?)`)
          .bind(a.uid, JSON.stringify(seen), Date.now()).run();
      }
      return json({ ok: true, seen });
    }

    /* ---- V3.30: gold that follows the account ----
     * The game sends the runs it has not had confirmed yet and every
     * purchase it knows; both are added, never replaced, and it gets back
     * the account's whole total earned and whole set of purchases. The
     * balance is earned minus the prices of what was bought - the prices
     * live in the game. */
    if (op === "wallet") {
      const runs = Array.isArray(body.runs) ? body.runs.slice(0, GOLD_RUNS_PER_CALL) : [];
      const buys = Array.isArray(body.buys) ? body.buys.slice(0, MAX_BUYS) : [];
      const now = Date.now(), st = [];
      for (const r of runs) {
        if (!Array.isArray(r) || !ridOk(r[0])) continue;
        const g = cleanInt(r[1], 0, GOLD_RUN_MAX);
        if (g === null) continue;
        st.push(db.prepare("INSERT OR IGNORE INTO gold_runs (uid, rid, g, at) VALUES (?, ?, ?, ?)").bind(a.uid, r[0], g, now));
      }
      const have = await db.prepare("SELECT COUNT(*) AS n FROM gold_buys WHERE uid = ?").bind(a.uid).first();
      let room = MAX_BUYS - ((have && have.n) || 0);
      for (const k of buys) {
        if (room <= 0) break;
        if (!buyKeyOk(k)) continue;
        st.push(db.prepare("INSERT OR IGNORE INTO gold_buys (uid, k, at) VALUES (?, ?, ?)").bind(a.uid, k, now));
        room--;
      }
      if (st.length) await db.batch(st);
      const e = await db.prepare("SELECT COALESCE(SUM(g), 0) AS g FROM gold_runs WHERE uid = ?").bind(a.uid).first();
      const { results } = await db.prepare("SELECT k FROM gold_buys WHERE uid = ?").bind(a.uid).all();
      return json({ ok: true, earned: (e && e.g) || 0, buys: (results || []).map((d) => d.k) });
    }

    /* ---- V3.33: the fresh purse, and what every run counted towards the
     * unlocks. Gold and purchases as before; each run's counts are stored
     * once under its id, and what comes back is the account's totals -
     * summed, or for the x keys the best any one run reached. */
    if (op === "wallet2" || op === "wallet3") {
      const W = op === "wallet3" ? "w3" : "w2";   /* V3.48 */
      const runs = Array.isArray(body.runs) ? body.runs.slice(0, GOLD_RUNS_PER_CALL) : [];
      const stats = Array.isArray(body.stats) ? body.stats.slice(0, GOLD_RUNS_PER_CALL) : [];
      const buys = Array.isArray(body.buys) ? body.buys.slice(0, MAX_BUYS) : [];
      const now = Date.now(), st = [];
      for (const r of runs) {
        if (!Array.isArray(r) || !ridOk(r[0])) continue;
        const g = cleanInt(r[1], 0, GOLD_RUN_MAX);
        if (g === null) continue;
        st.push(db.prepare(`INSERT OR IGNORE INTO ${W}_gold (uid, rid, g, at) VALUES (?, ?, ?, ?)`).bind(a.uid, r[0], g, now));
      }
      for (const r of stats) {
        if (!Array.isArray(r) || !ridOk(r[0])) continue;
        const o = cleanStats(r[1]);
        if (!o || !Object.keys(o).length) continue;
        st.push(db.prepare(`INSERT OR IGNORE INTO ${W}_stats (uid, rid, s, at) VALUES (?, ?, ?, ?)`).bind(a.uid, r[0], JSON.stringify(o), now));
      }
      const have = await db.prepare(`SELECT COUNT(*) AS n FROM ${W}_buys WHERE uid = ?`).bind(a.uid).first();
      let room = MAX_BUYS - ((have && have.n) || 0);
      for (const k of buys) {
        if (room <= 0) break;
        if (!buyKeyOk(k)) continue;
        st.push(db.prepare(`INSERT OR IGNORE INTO ${W}_buys (uid, k, at) VALUES (?, ?, ?)`).bind(a.uid, k, now));
        room--;
      }
      if (st.length) await db.batch(st);
      const e = await db.prepare(`SELECT COALESCE(SUM(g), 0) AS g FROM ${W}_gold WHERE uid = ?`).bind(a.uid).first();
      const b = await db.prepare(`SELECT k FROM ${W}_buys WHERE uid = ?`).bind(a.uid).all();
      const t = await db.prepare(
        `SELECT j.key AS k, CASE WHEN substr(j.key, 1, 1) = 'x' THEN MAX(j.value) ELSE SUM(j.value) END AS v
           FROM ${W}_stats, json_each(${W}_stats.s) AS j WHERE ${W}_stats.uid = ? GROUP BY j.key`).bind(a.uid).all();
      const tot = {};
      for (const d of t.results || []) if (/^[a-z]{1,8}$/.test(d.k)) tot[d.k] = Math.min(Number(d.v) || 0, 1e12);
      return json({ ok: true, earned: (e && e.g) || 0, buys: (b.results || []).map((d) => d.k), stats: tot });
    }

    if (op === "logout") {
      await db.prepare("DELETE FROM sessions WHERE th = ?").bind(await sha(body.token)).run();
      return json({ ok: true });
    }

    /* ---- a finished run ---- */
    if (op === "run") {
      const major = cleanMajor(body.v);
      const kills = cleanInt(body.kills, 0, 100_000_000), time = cleanInt(body.time, 0, 10_000_000);
      if (kills === null || time === null) return fail("bad run", 400);
      const row = { kills, time, ship: cleanShip(body.ship, a), at: Date.now() };
      const prev = await db.prepare("SELECT kills, time FROM runs WHERE major = ? AND uid = ?").bind(major, a.uid).first();
      if (better(row, prev))
        await db.prepare("INSERT OR REPLACE INTO runs (major, uid, kills, time, ship, at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(major, a.uid, row.kills, row.time, row.ship, row.at).run();
      return json({ ok: true, rows: await readBoard(db, major) });
    }

    /* ---- changing your own password: every other device is signed out ---- */
    if (op === "password") {
      const good = await checkHash(String(body.old ?? ""), a, env);
      if (good === null) { console.error("PEPPER is missing"); return fail("server error", 503); }
      if (!good) return fail("wrong password");
      if (!passOk(body.pass)) return fail("bad pass");
      const h = await makeHash(body.pass, env);
      await db.prepare("UPDATE accounts SET algo = ?, salt = ?, hash = ?, fails = 0, lockt = 0 WHERE uid = ?")
        .bind(h.algo, h.salt, h.hash, a.uid).run();
      await db.prepare("DELETE FROM sessions WHERE uid = ? AND th != ?").bind(a.uid, await sha(body.token)).run();
      return json({ ok: true });
    }

    /* ---- a forgotten password, reset by an admin ----
     * The player gets a temporary password to sign in with, and is signed
     * out everywhere until they use it. Eight digits: easy to read off a
     * screen and type on a phone, and with eight tries per quarter hour
     * nobody is guessing their way through a hundred million of them. */
    if (op === "reset") {
      if (!a.admin) return fail("not allowed", 403);
      const t = await db.prepare("SELECT * FROM accounts WHERE ukey = ?").bind(cleanName(body.name)).first();
      if (!t) return fail("no such player");
      const r = crypto.getRandomValues(new Uint32Array(8));
      let temp = "";
      for (const n of r) temp += String(n % 10);
      const h = await makeHash(temp, env);
      await db.prepare("UPDATE accounts SET algo = ?, salt = ?, hash = ?, fails = 0, lockt = 0 WHERE uid = ?")
        .bind(h.algo, h.salt, h.hash, t.uid).run();
      await db.prepare("DELETE FROM sessions WHERE uid = ?").bind(t.uid).run();
      return json({ ok: true, name: t.name, temp });
    }

    return fail("unknown op", 400);
  } catch (err) {
    console.error(op || "request", "failed", err);
    return fail("server error", 500);
  }
}
