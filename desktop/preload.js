// The one thing the game is allowed to ask of its window: close it.
// The page sees window.vvDesktop and shows QUIT on the main menu.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('vvDesktop', {
  quit: () => ipcRenderer.send('vv-quit')
});
