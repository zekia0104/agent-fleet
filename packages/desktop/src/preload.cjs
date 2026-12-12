const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agentFleetDesktop', {
  isDesktop: true,
  pickDirectory: () => ipcRenderer.invoke('desktop:pick-directory'),
  notify: (title, body) => ipcRenderer.invoke('desktop:notify', { title, body }),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  getAppVersion: () => ipcRenderer.invoke('desktop:get-version'),
});
