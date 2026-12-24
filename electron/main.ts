import { BrowserWindow, Menu, Tray, app, dialog, ipcMain, nativeImage, powerSaveBlocker, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComfyViewManager, type DrawerBounds } from './comfyView';
import { CoreSupervisor } from './coreSupervisor';
import { installMediaProtocols, registerPrivilegedSchemes } from './protocols';

registerPrivilegedSchemes();

const core = new CoreSupervisor();
let mainWindow: BrowserWindow | null = null;
let comfyView: ComfyViewManager | null = null;
let tray: Tray | null = null;
let autoCreationActive = false;
let powerSaveBlockerId: number | null = null;
let quitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    showMainWindow();
  });
}

function getWindowState(win: BrowserWindow | null) {
  if (!win || win.isDestroyed()) {
    return { maximized: false, fullScreen: false };
  }
  return {
    maximized: win.isMaximized(),
    fullScreen: win.isFullScreen(),
  };
}

function emitWindowState(win: BrowserWindow | null) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send('ekaki:window-state', getWindowState(win));
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function showAutoCreation() {
  showMainWindow();
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const open = () => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('ekaki:event', 'auto-creation-open', null);
    }
  };
  if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', open);
  else open();
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(autoCreationActive ? 'Ekaki · 自动创作运行中' : 'Ekaki · AI 创作工作台');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: autoCreationActive ? '返回自动创作' : '打开 Ekaki', click: autoCreationActive ? showAutoCreation : showMainWindow },
    ...(autoCreationActive ? [{ label: '停止所有运行中的自动创作', click: () => {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('ekaki:event', 'auto-creation-stop', null);
      }
    } }] : []),
    { type: 'separator' },
    { label: '退出 Ekaki', click: () => app.quit() },
  ]));
}

function setAutoCreationActive(active: boolean) {
  autoCreationActive = active;
  if (active && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!active && powerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) powerSaveBlocker.stop(powerSaveBlockerId);
    powerSaveBlockerId = null;
  }
  updateTrayMenu();
}

function createTray() {
  if (tray) return;
  const iconPath = path.join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'ekaki.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on('click', () => autoCreationActive ? showAutoCreation() : showMainWindow());
  updateTrayMenu();
}

function createMainWindow() {
  const preloadPath = path.join(__dirname, 'preload.cjs');
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: 'Ekaki · 晴空海蓝 AI 创作工作台',
    icon: path.join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'ekaki.png'),
    backgroundColor: '#F3F9FF',
    show: false,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          autoHideMenuBar: true,
        }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow = win;
  comfyView = new ComfyViewManager(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    const target = URL.parse(url);
    if (target && ['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) {
      void shell.openExternal(target.href).catch(() => dialog.showErrorBox('打开链接失败', '请检查系统默认浏览器设置。'));
    }
    return { action: 'deny' };
  });

  win.once('ready-to-show', () => {
    win.show();
    emitWindowState(win);
  });

  win.on('maximize', () => emitWindowState(win));
  win.on('unmaximize', () => emitWindowState(win));
  win.on('enter-full-screen', () => emitWindowState(win));
  win.on('leave-full-screen', () => emitWindowState(win));
  win.on('minimize', () => {
    if (autoCreationActive) win.hide();
  });
  win.on('close', (event) => {
    if (autoCreationActive && !quitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (
      input.type === 'keyDown' &&
      input.key === 'F11' &&
      !input.control &&
      !input.alt &&
      !input.meta &&
      !input.shift
    ) {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      emitWindowState(win);
    }
  });

  win.on('closed', () => {
    comfyView?.destroy();
    comfyView = null;
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const devUrl = process.env.EKAKI_DEV_URL || (!app.isPackaged ? 'http://127.0.0.1:5173' : '');
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'));
  }
}

function registerIpcHandlers() {
  ipcMain.handle(
    'ekaki:invoke',
    async (_event, command: string, args: Record<string, unknown>) => {
      return core.invoke(command, args);
    },
  );

  ipcMain.on(
    'ekaki:llm-stream-start',
    (event, streamId: string, requestBody: Record<string, unknown>) => {
      const sender = event.sender;
      core.startLlmStream(streamId, requestBody, {
        onHeaders: (info) => {
          if (!sender.isDestroyed()) {
            sender.send('ekaki:llm-stream-event', { streamId, type: 'headers', ...info });
          }
        },
        onChunk: (bytes) => {
          if (!sender.isDestroyed()) {
            sender.send('ekaki:llm-stream-event', { streamId, type: 'chunk', bytes });
          }
        },
        onDone: () => {
          if (!sender.isDestroyed()) {
            sender.send('ekaki:llm-stream-event', { streamId, type: 'done' });
          }
        },
        onError: (error) => {
          if (!sender.isDestroyed()) {
            sender.send('ekaki:llm-stream-event', { streamId, type: 'error', error });
          }
        },
      });
    },
  );

  ipcMain.on('ekaki:llm-stream-abort', (_event, streamId: string) => {
    core.abortLlmStream(streamId);
  });

  ipcMain.handle('ekaki:pick-folder', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle(
    'ekaki:comfy-sync',
    async (
      _event,
      params: { endpoint: string; bounds: DrawerBounds; visible: boolean },
    ) => {
      await comfyView?.sync(params.endpoint, params.bounds, params.visible);
    },
  );

  ipcMain.handle('ekaki:comfy-hide', async () => {
    await comfyView?.hide();
  });

  ipcMain.handle('ekaki:comfy-snapshot', () => {
    return comfyView?.getSnapshot() ?? null;
  });

  ipcMain.handle('ekaki:window-state-get', () => {
    return getWindowState(mainWindow);
  });

  ipcMain.handle('ekaki:auto-creation-active', (_event, active: boolean) => {
    setAutoCreationActive(active);
  });

  ipcMain.handle('ekaki:app-version', () => {
    return app.getVersion();
  });

  ipcMain.handle('ekaki:open-external', async (_event, rawUrl: string) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('无效的外部链接地址');
    }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('仅支持打开安全的 HTTP/HTTPS 链接');
    }
    await shell.openExternal(parsed.href);
  });

  ipcMain.handle('ekaki:install-update', async (_event, installerPath: string) => {
    if (process.platform !== 'win32') {
      throw new Error('当前平台暂不支持自动启动 Windows 安装包');
    }
    const allowedDir = path.resolve(os.tmpdir(), 'ekaki-updates');
    const resolved = path.resolve(String(installerPath ?? ''));
    const prefix = `${allowedDir.toLowerCase()}${path.sep}`;
    if (!resolved.toLowerCase().startsWith(prefix) || !resolved.toLowerCase().endsWith('.exe')) {
      throw new Error('拒绝运行非更新临时目录的安装包');
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error('找不到已下载的安装包，请重新下载');
    }
    if (!stat.isFile()) {
      throw new Error('更新安装包路径无效');
    }

    quitting = true;
    setAutoCreationActive(false);
    await comfyView?.hide().catch(() => undefined);
    tray?.destroy();
    tray = null;
    await core.stop();

    const child = spawn(resolved, [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    app.exit(0);
  });

  ipcMain.handle(
    'ekaki:window-control',
    (
      _event,
      action: 'minimize' | 'toggle-maximize' | 'toggle-fullscreen' | 'exit-fullscreen' | 'close',
    ) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      switch (action) {
        case 'minimize':
          if (mainWindow.isFullScreen()) {
            mainWindow.setFullScreen(false);
          }
          mainWindow.minimize();
          emitWindowState(mainWindow);
          break;
        case 'toggle-maximize':
          if (mainWindow.isFullScreen()) {
            mainWindow.setFullScreen(false);
          } else if (mainWindow.isMaximized()) {
            mainWindow.unmaximize();
          } else {
            mainWindow.maximize();
          }
          emitWindowState(mainWindow);
          break;
        case 'toggle-fullscreen':
          mainWindow.setFullScreen(!mainWindow.isFullScreen());
          emitWindowState(mainWindow);
          break;
        case 'exit-fullscreen':
          if (mainWindow.isFullScreen()) {
            mainWindow.setFullScreen(false);
          }
          emitWindowState(mainWindow);
          break;
        case 'close':
          mainWindow.close();
          break;
      }
    },
  );

  ipcMain.on(
    'ekaki:titlebar-tone',
    (_event, _tone: 'surface' | 'drawer-dark' | 'drawer-idle') => {
      // Custom renderer WindowControls now adapt directly via CSS tokens.
    },
  );

  core.onEvent((eventName, payload) => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('ekaki:event', eventName, payload);
    }
  });
}

void app.whenReady().then(async () => {
  try {
    await core.start();
  } catch (error) {
    dialog.showErrorBox(
      'Ekaki 启动失败',
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
    return;
  }

  installMediaProtocols(core);
  registerIpcHandlers();
  createTray();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  setAutoCreationActive(false);
  tray?.destroy();
  tray = null;
  void core.stop().finally(() => {
    app.exit(0);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
