// Volatile Void - desktop build. The game itself is game/index.html, the same
// file the website serves; this only gives it a window of its own, and keeps
// it up to date.
//
// UPDATES: every launch asks the website for its copy of the game. If that
// copy is a NEWER version than the newest one on this computer it is saved
// next to the player's settings and played from then on. So going live on the
// website updates every installed copy too, with no new download. Nothing
// here ever goes backwards, a broken or half-finished download is never kept,
// and with no internet the newest copy already on the computer is played.
//
// The game always runs from app://game/, whichever copy it is, so its saves
// (which belong to the address the page runs from) carry across updates.
const { app, BrowserWindow, shell, ipcMain, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');

const LIVE = 'https://volatile-void.knoxarok.workers.dev/';
const WAIT_MS = 2500;            // how long a launch waits for the website
const BUNDLED = path.join(__dirname, 'game');
let LOCAL = null;                // <user data>/game - set once the app is ready

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

// A game should be allowed to make sound from the first frame.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// One copy at a time: a second launch brings the open window forward.
if (!app.requestSingleInstanceLock()) { app.quit(); }

/* ---------------- versions ---------------- */
// "V3.24" -> [3, 24]. Compared part by part, so V3.10 is newer than V3.9.
function verOf(html) {
  const m = /var VERSION='V(\d+)\.(\d+)'/.exec(html || '');
  return m ? [+m[1], +m[2]] : null;
}
function newer(a, b) {
  if (!a) return false;
  if (!b) return true;
  return a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
}
function readHtml(dir) {
  try { return fs.readFileSync(path.join(dir, 'index.html'), 'utf8'); } catch (e) { return null; }
}
// Only something that is plainly the whole game is ever kept or played.
function looksWhole(html) {
  return !!html && html.length > 100000 && /<title>VOLATILE VOID<\/title>/.test(html) &&
         /<\/html>\s*$/i.test(html) && !!verOf(html);
}
function localVer() { const h = readHtml(LOCAL); return looksWhole(h) ? verOf(h) : null; }
function bundledVer() { return verOf(readHtml(BUNDLED)); }
// Where the game is played from this launch: the newer of the two copies.
function gameDir() { return newer(localVer(), bundledVer()) ? LOCAL : BUNDLED; }

/* ---------------- fetching an update ---------------- */
function readMeta() {
  try { return JSON.parse(fs.readFileSync(path.join(LOCAL, 'meta.json'), 'utf8')); } catch (e) { return {}; }
}
function writeMeta(res, v) {
  try { fs.writeFileSync(path.join(LOCAL, 'meta.json'), JSON.stringify({ etag: res.headers.get('etag') || '', seen: 'V' + v.join('.') })); } catch (e) {}
}
async function checkForUpdate() {
  const meta = readMeta();
  const headers = {};
  // "unchanged since last time" only counts if last time's version is one we
  // actually still have - if the saved copy went missing, fetch it whole
  const seen = verOf("var VERSION='" + (meta.seen || '') + "'");
  const best = newer(localVer(), bundledVer()) ? localVer() : bundledVer();
  if (meta.etag && seen && !newer(seen, best)) headers['If-None-Match'] = meta.etag;
  const res = await net.fetch(LIVE, { headers, cache: 'no-store' });
  if (res.status === 304) return 'unchanged';
  if (!res.ok) return 'http ' + res.status;
  const html = await res.text();
  if (!looksWhole(html)) return 'not the game';
  const v = verOf(html);
  const have = newer(localVer(), bundledVer()) ? localVer() : bundledVer();
  if (!newer(v, have)) {
    // same as or older than what this computer already has: remember the tag
    // so the next launch is a quick "unchanged", and keep playing what we have
    writeMeta(res, v);
    return 'no newer (site V' + v.join('.') + ')';
  }
  // write beside, then swap in, so a crash mid-write never leaves half a game
  const tmp = path.join(LOCAL, 'index.html.part');
  fs.writeFileSync(tmp, html, 'utf8');
  fs.renameSync(tmp, path.join(LOCAL, 'index.html'));
  writeMeta(res, v);
  return 'updated to V' + v.join('.');
}

/* ---------------- serving the game ---------------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
                '.json': 'application/json', '.js': 'text/javascript' };
function serve(req) {
  const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
  if (rel.split('/').some(p => p === '..')) return new Response('no', { status: 403 });
  // index.html from whichever copy is newest; icons and the rest from the
  // bundled game, which a downloaded copy does not carry
  const dirs = rel === 'index.html' ? [gameDir(), BUNDLED] : [BUNDLED];
  for (const d of dirs) {
    try {
      const buf = fs.readFileSync(path.join(d, rel));
      return new Response(buf, { headers: { 'content-type': TYPES[path.extname(rel)] || 'application/octet-stream' } });
    } catch (e) { /* try the next */ }
  }
  return new Response('not found', { status: 404 });
}

/* ---------------- the window ---------------- */
let win = null;
function create() {
  win = new BrowserWindow({
    width: 1280, height: 720, minWidth: 640, minHeight: 360,
    useContentSize: true,
    backgroundColor: '#05040c',
    title: 'Volatile Void',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  win.setMenu(null);

  // F11 or Alt+Enter: full screen on and off.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11' || (input.key === 'Enter' && input.alt)) {
      win.setFullScreen(!win.isFullScreen());
      e.preventDefault();
    }
  });

  // Anything that points off the game opens in the player's own browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('app://game/')) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
}

// QUIT on the game's main menu.
ipcMain.on('vv-quit', () => app.quit());

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

app.whenReady().then(async () => {
  LOCAL = path.join(app.getPath('userData'), 'game');
  try { fs.mkdirSync(LOCAL, { recursive: true }); } catch (e) {}
  protocol.handle('app', serve);
  create();
  // Give the website a moment. If an update lands in time it is played now;
  // if not, it carries on in the background and is played next launch.
  let result = 'waiting';
  const check = checkForUpdate().then(r => { result = r; }, e => { result = 'offline (' + ((e && e.message) || e) + ')'; });
  await Promise.race([check, new Promise(r => setTimeout(r, WAIT_MS))]);
  global.vvUpdate = () => ({ result, playing: gameDir() === LOCAL ? 'downloaded' : 'bundled', local: localVer(), bundled: bundledVer() });
  win.loadURL('app://game/index.html');
});
app.on('window-all-closed', () => app.quit());
