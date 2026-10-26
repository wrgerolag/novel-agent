; 桌面安装器/卸载器定制（electron-builder 默认 include 路径）。
;
; 卸载默认保留数据目录（作品、数据库、备份）；只有交互式卸载时用户明确选「是」，
; 或无人值守卸载设 NOVEL_UNINSTALL_DELETE_DATA=1，才删除。数据目录来自主进程写的
; %APPDATA%\NovelAgent\data-root.txt（纯文本，无换行）；没有则退回 %LOCALAPPDATA%\novel-agent。
;
; 删除前必须看到 pgdata\PG_VERSION：即使路径文件被写坏，也不会对任意目录执行 RMDir /r。

!include "LogicLib.nsh"
!include "FileFunc.nsh"

!macro customUnInstall
  ReadEnvStr $R0 "APPDATA"
  StrCpy $R1 "$R0\NovelAgent\data-root.txt"
  StrCpy $R2 ""
  ${If} ${FileExists} "$R1"
    FileOpen $R3 "$R1" r
    FileRead $R3 $R2
    FileClose $R3
  ${EndIf}
  ${If} $R2 == ""
    ReadEnvStr $R4 "LOCALAPPDATA"
    StrCpy $R2 "$R4\novel-agent"
  ${EndIf}

  IfFileExists "$R2\pgdata\PG_VERSION" 0 NovelAgentDataDone
  ReadEnvStr $R9 "NOVEL_UNINSTALL_DELETE_DATA"
  ${If} $R9 == "1"
    Goto NovelAgentDeleteData
  ${EndIf}
  ${IfNot} ${Silent}
    MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除数据目录？$\r$\n$R2$\r$\n$\r$\n选择「否」会保留作品、备份与数据库；选择「是」不可恢复。" IDNO NovelAgentDataDone
    Goto NovelAgentDeleteData
  ${EndIf}
  Goto NovelAgentDataDone

  NovelAgentDeleteData:
    RMDir /r "$R2"
  NovelAgentDataDone:
!macroend
