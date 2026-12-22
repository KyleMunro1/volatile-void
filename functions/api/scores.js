/* Volatile Void's leaderboard at /api/scores, for Cloudflare.
 *
 * The same board the Netlify function ran - same rules, same answers - kept in
 * a D1 database bound as DB instead of Netlify Blobs. The game cannot tell
 * which one it is talking to. Nothing here depends on Netlify any more: the
 * old board's runs are carried in this file (OLD_ROWS) and seeded in once. worker/index.js hands /api/scores requests here;
 * the same export also works as a Pages Function.
 *
 * One row per player per major version: a player only ever writes their own
 * row, so there is no shared counter and no race between people. Scores sit
 * under the game's MAJOR version, so a rebalance starts a clean table.
 *
 * Everything that reaches this file comes off the public internet, so none of
 * it is trusted. */

const MAX_ROWS = 200;
const NAME_MAX = 14;

/* FAE is one player's own hull and SABLE another's. Each has to be listed or
 * the server quietly turns their runs BLUE on the board. */
const SHIPS = ["YELLOW", "BLUE", "RED", "GREEN", "ORANGE", "PURPLE", "FAE", "SABLE"];

/* The board answers any page that asks - the game on its own site, its
 * itch.io page (served from itch's CDN in a frame), a preview. No cookies are
 * involved, so an open answer gives nothing away. */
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

/* ---- the tables, made on first use so setting up needs no console step ---- */
let ready = null;
function setup(db) {
  if (!ready) {
    ready = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS rows (
        major TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
        wave INTEGER, score INTEGER, kills INTEGER, time INTEGER,
        ship TEXT NOT NULL, at INTEGER NOT NULL, tag TEXT, PRIMARY KEY (major, id))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, ship TEXT NOT NULL, at INTEGER NOT NULL)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`),
    ]).then(() => seedOld(db)).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

/* ---- cleaning what comes in ---- */
function cleanName(v) {
  const s = String(v ?? "").toUpperCase().replace(/[^A-Z0-9 _.-]/g, "").trim();
  return s.slice(0, NAME_MAX) || "ANON";
}
function cleanInt(v, lo, hi) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) return null;
  return n;
}
function cleanId(v) {
  const s = String(v ?? "");
  return /^[a-z0-9]{6,32}$/.test(s) ? s : null;
}
function cleanMajor(v) {
  const s = String(v ?? "1").replace(/[^0-9]/g, "");
  return s.slice(0, 4) || "1";
}
function cleanShip(v) {
  return SHIPS.includes(String(v)) ? String(v) : "BLUE";
}

/* ---- rows ----
 * Two kinds: Void Runner's ranked by wave then score, Endless's by kills then
 * seconds lasted. A row is one or the other; every comparison asks which. */
function timed(r) {
  return !!r && typeof r.kills === "number";
}
/* A run only counts if it beats what that player already has. A timed row
 * always replaces an untimed one under the same key. */
function better(next, prev) {
  if (!prev) return true;
  if (timed(next)) {
    if (!timed(prev)) return true;
    return next.kills > prev.kills || (next.kills === prev.kills && (next.time ?? 0) > (prev.time ?? 0));
  }
  if (timed(prev)) return false;
  if (next.wave !== prev.wave) return next.wave > prev.wave;
  return next.score > prev.score;
}
function order(a, b) {
  if (timed(a) || timed(b))
    return ((b.kills ?? -1) - (a.kills ?? -1)) || ((b.time ?? 0) - (a.time ?? 0)) || (a.at - b.at);
  return (b.wave - a.wave) || (b.score - a.score) || (a.at - b.at);
}
/* A database row back into the shape the game knows: NULL columns are left
 * out rather than sent as null, so timed() reads it the way it always has. */
function fromDb(d) {
  if (!d) return null;
  const r = { name: d.name, ship: d.ship, at: d.at };
  if (d.kills !== null && d.kills !== undefined) { r.kills = d.kills; r.time = d.time ?? 0; }
  else { r.wave = d.wave; r.score = d.score; }
  return r;
}
async function getRow(db, major, id) {
  return fromDb(await db.prepare("SELECT * FROM rows WHERE major = ? AND id = ?").bind(major, id).first());
}
function putRow(db, major, id, r, tag = null) {
  return db.prepare(`INSERT OR REPLACE INTO rows (major, id, name, wave, score, kills, time, ship, at, tag)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(major, id, r.name, r.wave ?? null, r.score ?? null, r.kills ?? null,
          timed(r) ? (r.time ?? 0) : null, r.ship, r.at, tag)
    .run();
}

/* A player id is also that player's recovery code, so it is never sent out.
 * A row carries the first 16 hex characters of the id's SHA-256 instead -
 * enough for a client to find its own row, useless for posting as somebody
 * else. */
async function sha(v) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function rowTag(id) {
  return (await sha(id)).slice(0, 16);
}

async function readBoard(db, major) {
  const { results } = await db.prepare("SELECT * FROM rows WHERE major = ?").bind(major).all();
  const rows = await Promise.all((results || []).map(async (d) => ({ ...fromDb(d), h: d.tag || await rowTag(d.id) })));
  return rows.sort(order).slice(0, MAX_ROWS);
}

/* ---- carried over from the Netlify board ----
 * The old board only ever showed a row's tag (the first 16 hex characters of
 * the SHA-256 of its owner's code), never the code. These are its runs as it
 * stood when Endless moved, Dec 2026. They go onto this board once, under a
 * placeholder key no client can post to, so they show from day one. The
 * first time the code whose tag matches reaches this board - a run, a
 * register, a code check or a merge - the row moves onto that code. */
const OLD_ROWS = [
  { major: "50", name: "SOFIHATTA", kills: 196917, time: 3303, ship: "FAE",   at: 1797506622708, h: "a84cd848ece36ce6" },
  { major: "50", name: "KNOXARO",   kills: 5276,   time: 843,  ship: "SABLE", at: 1796934917394, h: "869f53d2f8e93a81" },
  { major: "50", name: "MITRO",     kills: 5065,   time: 1136, ship: "BLUE",  at: 1795966858369, h: "01deedb4634c5c30" },
];
const OLD_KEY = "old:";
async function seedOld(db) {
  if (await db.prepare("SELECT 1 FROM meta WHERE k = 'seed_netlify'").first()) return;
  for (const o of OLD_ROWS)
    await putRow(db, o.major, OLD_KEY + o.h,
      { name: o.name, kills: o.kills, time: o.time, ship: o.ship, at: o.at }, o.h);
  await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('seed_netlify', ?)").bind(String(Date.now())).run();
}
async function claimOld(db, id) {
  const tag = await rowTag(id);
  const { results } = await db.prepare("SELECT * FROM rows WHERE id = ?").bind(OLD_KEY + tag).all();
  for (const d of results || []) {
    const r = fromDb(d), have = await getRow(db, d.major, id);
    if (better(r, have)) await putRow(db, d.major, id, r);
    await db.prepare("DELETE FROM rows WHERE major = ? AND id = ?").bind(d.major, d.id).run();
  }
}

/* A code from Void Runner is a real code here too - players bring theirs
 * across - so a check that finds nothing here asks those boards before
 * saying no. */
const VR_BOARDS = [
  "https://knox-voidrunner.netlify.app/api/scores?v=4",
  "https://knox-voidrunner.netlify.app/api/scores?v=2",
];
async function vrRow(id) {
  for (const u of VR_BOARDS) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
      const d = await r.json();
      const hit = (d.rows || []).find((x) => x.id === id);
      if (hit) return { name: String(hit.name || ""), ship: String(hit.ship || "") };
    } catch { /* the old site being slow or down must not break a check */ }
  }
  return null;
}
/* Does this code belong to anyone? Registered here, a row on any board here,
 * or a row on Void Runner's boards. */
async function lookup(db, id) {
  const p = await db.prepare("SELECT * FROM players WHERE id = ?").bind(id).first();
  const row = fromDb(await db.prepare("SELECT * FROM rows WHERE id = ? ORDER BY at DESC LIMIT 1").bind(id).first());
  if (p || row) return { name: (p && p.name) || (row && row.name) || "", ship: (row && row.ship) || (p && p.ship) || "" };
  return vrRow(id);
}

/* ---- the routes ---- */
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (!env.DB) return json({ ok: false, error: "no database bound" }, 500);
  const db = env.DB;
  try { await setup(db); } catch (err) {
    console.error("setup failed", err);
    return json({ ok: false, error: "setup failed" }, 500);
  }
  const url = new URL(request.url);

  if (request.method === "GET") {
    try {
      return json({ ok: true, rows: await readBoard(db, cleanMajor(url.searchParams.get("v"))) });
    } catch (err) {
      console.error("board read failed", err);
      return json({ ok: false, error: "read failed" }, 500);
    }
  }

  if (request.method !== "POST") return json({ ok: false, error: "method" }, 405);

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "bad json" }, 400); }
  if (!body || typeof body !== "object") return json({ ok: false, error: "bad json" }, 400);

  /* Is this a real code? Answered without the code ever leaving the server. */
  if (body.check !== undefined) {
    const code = cleanId(body.check);
    if (!code) return json({ ok: true, exists: false });
    try {
      await claimOld(db, code);
      const hit = await lookup(db, code);
      return json({ ok: true, exists: !!hit, name: hit ? hit.name : "", ship: hit ? hit.ship : "" });
    } catch (err) {
      console.error("check failed", err);
      return json({ ok: false, error: "check failed" }, 500);
    }
  }

  /* A client saying it exists, with the name and hull it goes by. */
  if (body.register !== undefined) {
    const rid = cleanId(body.id);
    if (!rid) return json({ ok: false, error: "bad id" }, 400);
    const name = String(body.name ?? "").trim() ? cleanName(body.name) : "";
    const rship = cleanShip(body.ship);
    try {
      const prev = await db.prepare("SELECT * FROM players WHERE id = ?").bind(rid).first();
      if (!prev || prev.name !== name || prev.ship !== rship) {
        await db.prepare("INSERT OR REPLACE INTO players (id, name, ship, at) VALUES (?, ?, ?, ?)")
          .bind(rid, name || (prev ? prev.name : ""), rship, Date.now()).run();
      }
      await claimOld(db, rid);
      return json({ ok: true });
    } catch (err) {
      console.error("register failed", err);
      return json({ ok: false, error: "register failed" }, 500);
    }
  }

  /* Recovering a code on a device that already had an id: the better of the
   * two rows ends up under the code, and the old id's row and registration
   * go, so one player never sits on the board twice. Only the device holding
   * the old id can ask, and it has just proved it knows the new one. */
  if (body.merge !== undefined) {
    const to = cleanId(body.id), from = cleanId(body.from), mmajor = cleanMajor(body.v);
    if (!to || !from || to === from) return json({ ok: false, error: "bad merge" }, 400);
    try {
      await claimOld(db, to);
      await claimOld(db, from);
      const old = await getRow(db, mmajor, from), have = await getRow(db, mmajor, to);
      const reg = await db.prepare("SELECT * FROM players WHERE id = ?").bind(to).first();
      if (old) {
        if (better(old, have)) {
          const name = (have && have.name) || (reg && reg.name) || old.name;
          await putRow(db, mmajor, to, { ...old, name });
        }
        await db.prepare("DELETE FROM rows WHERE major = ? AND id = ?").bind(mmajor, from).run();
      }
      const oreg = await db.prepare("SELECT * FROM players WHERE id = ?").bind(from).first();
      if (oreg) {
        if (!reg) await db.prepare("INSERT OR REPLACE INTO players (id, name, ship, at) VALUES (?, ?, ?, ?)")
          .bind(to, oreg.name, oreg.ship, oreg.at).run();
        await db.prepare("DELETE FROM players WHERE id = ?").bind(from).run();
      }
      return json({ ok: true, rows: await readBoard(db, mmajor) });
    } catch (err) {
      console.error("merge failed", err);
      return json({ ok: false, error: "merge failed" }, 500);
    }
  }

  /* A finished run. */
  const id = cleanId(body.id), major = cleanMajor(body.v), ship = cleanShip(body.ship);
  let row;
  if (body.kills !== undefined) {
    /* Endless: kills, and seconds lasted. The bounds only throw out garbage. */
    const kills = cleanInt(body.kills, 0, 100_000_000), time = cleanInt(body.time, 0, 10_000_000);
    if (!id || kills === null || time === null) return json({ ok: false, error: "bad run" }, 400);
    row = { name: cleanName(body.name), kills, time, ship, at: Date.now() };
  } else {
    const wave = cleanInt(body.wave, 1, 100_000), score = cleanInt(body.score, 0, 1_000_000_000);
    if (!id || wave === null || score === null) return json({ ok: false, error: "bad score" }, 400);
    row = { name: cleanName(body.name), wave, score, ship, at: Date.now() };
  }
  try {
    await claimOld(db, id);
    const prev = await getRow(db, major, id);
    /* Keep the better run. A name is who you are, so it follows you onto
     * whatever run is standing; a hull belongs to the run that earned the
     * place, so a worse run never recolours the record. */
    if (better(row, prev)) await putRow(db, major, id, row);
    else if (prev && prev.name !== row.name)
      await db.prepare("UPDATE rows SET name = ? WHERE major = ? AND id = ?").bind(row.name, major, id).run();
    return json({ ok: true, rows: await readBoard(db, major) });
  } catch (err) {
    console.error("score write failed", err);
    return json({ ok: false, error: "write failed" }, 500);
  }
}
