// 只暴露窗口控制需要的几个方法，别的一概不给页面。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('harnessDesktop', {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  state: () => ipcRenderer.invoke('window:state'),
  info: () => ipcRenderer.invoke('app:info'),
  onMaximizeChange: (handler) => {
    const listener = (_event, maximized) => handler(maximized)
    ipcRenderer.on('window:maximized', listener)
    return () => ipcRenderer.removeListener('window:maximized', listener)
  },
})
