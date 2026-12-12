const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} = require('electron');
const { startFleetServer } = require('./server.cjs');

let mainWindow = null;
let tray = null;
let fleetServer = null;
let isQuitting = false;
let shownTrayHint = false;

function logBoot(msg) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'desktop.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    // ignore logging failure
  }
}

process.on('uncaughtException', (err) => {
  logBoot(`uncaughtException: ${err instanceof Error ? err.stack || err.message : String(err)}`);
});

process.on('unhandledRejection', (err) => {
  logBoot(`unhandledRejection: ${err instanceof Error ? err.stack || err.message : String(err)}`);
});

function getWebDistDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'web')
    : path.join(__dirname, 'web');
}

function getIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'icon.png')
    : path.resolve(__dirname, '../assets/icon.png');
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function registerIpc() {
  ipcMain.handle('desktop:pick-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择本地项目目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('desktop:notify', (_event, payload) => {
    if (!Notification.isSupported()) return;
    const title = String(payload?.title || 'Agent Fleet');
    const body = payload?.body ? String(payload.body) : '';
    new Notification({ title, body, icon: getIconPath() }).show();
  });

  ipcMain.handle('desktop:open-external', async (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
    }
  });

  ipcMain.handle('desktop:get-version', () => app.getVersion());
}

function createTray() {
  try {
    const icon = nativeImage.createFromPath(getIconPath());
    tray = new Tray(icon.isEmpty() ? getIconPath() : icon);
    tray.setToolTip('Agent Fleet · 多智能体指挥中心');

    const menu = Menu.buildFromTemplate([
      {
        label: '打开主界面',
        click: () => showMainWindow(),
      },
      {
        label: '在浏览器打开',
        click: () => {
          if (fleetServer?.url) {
            void shell.openExternal(fleetServer.url);
          }
        },
      },
      { type: 'separator' },
      {
        label: '彻底退出',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(menu);
    tray.on('double-click', () => showMainWindow());
  } catch (err) {
    logBoot(`tray_error ${err instanceof Error ? err.stack : String(err)}`);
  }
}

async function createWindow() {
  const webDistDir = getWebDistDir();
  fleetServer = await startFleetServer({
    host: '127.0.0.1',
    port: 4318,
    fallbackRandomPort: true,
    webDistDir,
  });
  logBoot(`server_ready ${fleetServer.url} (web=${webDistDir})`);

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: 'Agent Fleet · 多智能体指挥中心',
    backgroundColor: '#090b10',
    autoHideMenuBar: true,
    icon: getIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  logBoot('window_created');

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      if (!shownTrayHint && Notification.isSupported()) {
        shownTrayHint = true;
        new Notification({
          title: 'Agent Fleet 仍在后台运行',
          body: '已最小化到系统托盘，下层 Agent 可继续工作；右键托盘图标可彻底退出。',
          icon: getIconPath(),
        }).show();
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(fleetServer.url);
  logBoot('url_loaded');
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app
    .whenReady()
    .then(async () => {
      logBoot('boot_start');
      app.setAppUserModelId('com.zekia0104.agent-fleet');
      registerIpc();
      createTray();
      await createWindow();
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      logBoot(`boot_error ${msg}`);
      console.error('[desktop] failed to boot:', err);
      dialog.showErrorBox('Agent Fleet 启动失败', err instanceof Error ? err.message : String(err));
      isQuitting = true;
      app.quit();
    });
}

app.on('before-quit', async (event) => {
  if (fleetServer) {
    const serverToClose = fleetServer;
    fleetServer = null;
    event.preventDefault();
    try {
      await serverToClose.close();
    } finally {
      app.exit(0);
    }
  }
});

app.on('window-all-closed', () => {
  if (isQuitting) {
    app.quit();
  }
});
