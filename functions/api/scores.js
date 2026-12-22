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

/* Carried over from the recovery codes. A device that still has one of these
 * codes saved sends it when its player signs in, and the account picks up
 * what the code used to unlock. Matched on the first 16 hex characters of the
 * code's SHA-256 - never the code itself, which must not be in this file. */
const PERKS = {
  "a84cd848ece36ce6": { hull: "FAE", admin: 0 },
  "869f53d2f8e93a81": { hull: "SABLE", admin: 1 },
};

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
function cleanShip(v, acct) {
  const s = String(v);
  if (!SHIPS.includes(s)) return "BLUE";
  /* a personal hull only on the account it belongs to */
  if ((s === "FAE" || s === "SABLE") && (!acct || acct.hull !== s)) return "BLUE";
  return s;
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
function me(a) {
  return { name: a.name, h: a.pub, hull: a.hull || "", admin: !!a.admin };
}
/* A saved recovery code, if the device still has one, passes on what it
 * unlocked. Never takes anything away. */
async function applyPerks(db, a, legacy) {
  const code = String(legacy ?? "");
  if (!/^[a-z0-9]{6,32}$/.test(code)) return a;
  const p = PERKS[(await sha(code)).slice(0, 16)];
  if (!p) return a;
  const admin = (a.admin || p.admin) ? 1 : 0;
  if (a.hull === p.hull && a.admin === admin) return a;
  await db.prepare("UPDATE accounts SET hull = ?, admin = ? WHERE uid = ?").bind(p.hull, admin, a.uid).run();
  return { ...a, hull: p.hull, admin };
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
      let a = await db.prepare("SELECT * FROM accounts WHERE uid = ?").bind(uid).first();
      a = await applyPerks(db, a, body.legacy);
      return json({ ok: true, token: await newSession(db, uid), me: me(a) });
    }

    /* ---- signing in ---- */
    if (op === "login") {
      const name = cleanName(body.name);
      let a = name ? await db.prepare("SELECT * FROM accounts WHERE ukey = ?").bind(name).first() : null;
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
      a = await applyPerks(db, a, body.legacy);
      return json({ ok: true, token: await newSession(db, a.uid), me: me(a) });
    }

    /* Everything below needs a signed-in player. */
    const a = await whoIs(db, body.token);
    if (!a) return fail("signed out");

    if (op === "me") return json({ ok: true, me: me(await applyPerks(db, a, body.legacy)) });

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
