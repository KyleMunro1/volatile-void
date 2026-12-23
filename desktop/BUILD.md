# Volatile Void – desktop build

The game itself is `public/index.html`. This folder only wraps it in a window (Electron).

Installed copies update themselves. Each launch fetches the live site. If the site's `VERSION` is newer, the app saves that copy and plays it. It never goes backwards, it never keeps a cut-off download, and it works offline. So a bad release has to be fixed by going live with a higher version, not by rolling back.

A new zip is only needed when something in this folder changes.

## Build

```
mkdir -p game/icons && cp ../public/index.html ../public/manifest.webmanifest game/ && cp ../public/icons/* game/icons/
npm install --save-dev electron @electron/packager
npx @electron/packager . "Volatile Void" --platform=win32 --arch=x64 --icon=icon.ico --out=out --overwrite --asar \
  --app-copyright="KNOXAROK" --win32metadata.CompanyName=KNOXAROK --win32metadata.FileDescription="Volatile Void" \
  --win32metadata.ProductName="Volatile Void" --ignore="^/out" --ignore="^/icon.ico" --ignore="^/node_modules"
```

Optional: delete every file in `out/*/locales` except `en-US.pak`, which saves about 48 MB. Then zip the `out/Volatile Void-win32-x64` folder.
