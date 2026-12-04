; electron-builder NSIS 自定义片段：装完后把快捷方式指向启动器（launch.vbs），
; 而不是直接指向 exe。原因：某些宿主（DSH / IDE / 安装器）会给子进程注入
; ELECTRON_RUN_AS_NODE=1，那种环境下直接双击 exe 会让 Electron 当纯 Node 跑、
; 静默退出 —— 用户看到的就是「点了没反应」。启动器会先清掉这个变量。
; 生成卸载器时（BUILD_UNINSTALLER）不要建快捷方式：那时没有安装上下文，CreateShortCut 会失败
!macro customInstall
  !ifndef BUILD_UNINSTALLER
  ; 桌面快捷方式
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$SYSDIR\wscript.exe" '//nologo "$INSTDIR\launch.vbs"' "$INSTDIR\mini-harness.exe" 0
  ; 开始菜单快捷方式
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$SYSDIR\wscript.exe" '//nologo "$INSTDIR\launch.vbs"' "$INSTDIR\mini-harness.exe" 0
  !endif
!macroend
