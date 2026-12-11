Option Explicit

' WorkDaddy 自动更新中介脚本（Windows）。
'
' 为什么需要它：
'   Node 在 Windows 上 spawn 的子进程会被放进 Job Object，父进程（daemon）退出时 job 关闭，
'   子进程会被 KILL_ON_JOB_CLOSE 连带杀死；而 detached:true 虽能解耦，但 PowerShell 5.1 / cmd.exe
'   是 console 程序，在 detached（无控制台）环境下宿主初始化会静默退出、-File 脚本根本不执行。
'   wscript.exe 是 GUI 子系统进程（不依赖控制台），其 WScript.Shell.Run 通过 ShellExecute 创建
'   完全独立的进程树，父进程死活都不影响更新脚本继续执行。这就是 Windows 上唯一可靠的
'   "父进程退出后子进程仍继续" 通道。
'
' 【ShellExecute 的坑】sh.Run 的命令行第一个 token 必须是"可解析的可执行文件"：
'   带双引号包裹的完整路径（"C:\...\powershell.exe"）或裸名（powershell.exe）才可靠——
'   实测"完整路径不带引号"(V2) 与"引号路径"(V1) 都可能静默失败；裸名 100% 可靠。
'   因此这里固定写死 powershell.exe 裸名（System32 恒在 PATH），后续所有参数一律加双引号。
'
' 用法（由 daemon.js applyUpdate() 调用）：
'   wscript.exe //nologo apply-update.vbs <apply-update.ps1> -SrcPackage <package> -AppDir <dir> -Port <port> -LogPath <log> -AttemptId <id> [-DeadlineAt <iso>]

Dim shell, i, cmd, argText, hasBadArgument
Set shell = CreateObject("WScript.Shell")

Function FindArgument(name)
  Dim index, found
  found = ""
  For index = 0 To WScript.Arguments.Count - 2
    If LCase(WScript.Arguments(index)) = LCase(name) Then
      found = WScript.Arguments(index + 1)
      Exit For
    End If
  Next
  FindArgument = found
End Function

Function JsonEscape(value)
  Dim text
  text = CStr(value)
  text = Replace(text, "\", "\\")
  text = Replace(text, Chr(34), "\""")
  text = Replace(text, Chr(10), "\n")
  text = Replace(text, Chr(13), "\r")
  JsonEscape = text
End Function

' 【参数转义】daemon 传进来的包路径、安装目录、日志路径都可能含空格，理论上也可能含双引号。
' CommandLineToArgvW 的规则是「引号内双写引号表示一个引号字符」，所以一律先双写引号再整体
' 加引号，路径含空格/引号时不会破坏命令结构。CR/LF/TAB 无法在单行命令行里安全表达，会被
' powershell.exe 拆成多个参数（即参数注入），遇到就直接拒绝执行并写失败回执。
Function HasControlChar(value)
  Dim text
  text = CStr(value)
  HasControlChar = (InStr(text, vbCr) > 0 Or InStr(text, vbLf) > 0 Or InStr(text, vbTab) > 0)
End Function

Function QuoteArgument(value)
  Dim text
  text = CStr(value)
  QuoteArgument = """" & Replace(text, """", """""") & """"
End Function

Function IsoLocal(value)
  IsoLocal = Year(value) & "-" & Right("0" & Month(value), 2) & "-" & Right("0" & Day(value), 2) & _
    "T" & Right("0" & Hour(value), 2) & ":" & Right("0" & Minute(value), 2) & ":" & Right("0" & Second(value), 2)
End Function

Sub AppendUtf8(path, text)
  Dim fso, stream, exists
  Set fso = CreateObject("Scripting.FileSystemObject")
  exists = fso.FileExists(path)
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 2
  stream.Charset = "utf-8"
  If exists Then
    stream.Open
    stream.LoadFromFile path
    stream.Position = stream.Size
  Else
    stream.Open
  End If
  stream.WriteText text, 1
  stream.SaveToFile path, 2
  stream.Close
End Sub

Sub WriteUtf8(path, text)
  Dim stream
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 2
  stream.Charset = "utf-8"
  stream.Open
  stream.WriteText text, 1
  stream.SaveToFile path, 2
  stream.Close
End Sub

Sub WriteSpawnFailureReceipt(errNumber, description)
  Dim fso, logPath, receiptPath, attemptId, deadlineAt, startedAt, json, line
  Set fso = CreateObject("Scripting.FileSystemObject")
  logPath = FindArgument("-LogPath")
  If logPath = "" Then logPath = fso.BuildPath(shell.ExpandEnvironmentStrings("%TEMP%"), "workdaddy-apply-spawn-error.log")
  attemptId = FindArgument("-AttemptId")
  If attemptId = "" Then attemptId = "unknown"
  deadlineAt = FindArgument("-DeadlineAt")
  If deadlineAt = "" Then deadlineAt = IsoLocal(DateAdd("n", 30, Now))
  startedAt = IsoLocal(Now)
  json = "{""attemptId"":""" & JsonEscape(attemptId) & """,""status"":""error"",""stage"":""precheck""," & _
    """stageStartedAt"":""" & startedAt & """,""stageDeadlineAt"":""" & deadlineAt & """," & _
    """deadlineAt"":""" & deadlineAt & """,""pid"":0,""error"":""" & JsonEscape(description) & """," & _
    """errorCode"":""spawn-error"",""retryable"":true,""manualRequired"":false," & _
    """progressKnown"":false,""progress"":null,""rollbackSucceeded"":true,""finishedAt"":""" & startedAt & """}"
  line = "[apply] " & startedAt & " FAILED attempt=" & attemptId & " stage=precheck error=" & description & vbCrLf & _
    "[apply] " & startedAt & " ATTEMPT " & json & vbCrLf
  On Error Resume Next
  AppendUtf8 logPath, line
  receiptPath = fso.BuildPath(fso.GetParentFolderName(logPath), "apply-attempt.json")
  WriteUtf8 receiptPath, json & vbCrLf
  On Error GoTo 0
End Sub

' ShellExecute can return 0 even when PowerShell was started successfully.
' Do not write a terminal failure receipt from rc=0 alone: that makes daemon
' report a failed update while the script is still replacing files. Wait for
' apply-attempt.json to contain an installing receipt with the same attemptId;
' only a timeout is a real spawn failure.
Function ReadAllText(path)
  Dim stream, text
  text = ""
  On Error Resume Next
  Set stream = CreateObject("ADODB.Stream")
  stream.Type = 2
  stream.Charset = "utf-8"
  stream.Open
  stream.LoadFromFile path
  text = stream.ReadText
  stream.Close
  On Error GoTo 0
  ReadAllText = text
End Function

Function WaitForScriptStart(attemptId, timeoutMs)
  Dim fso, logPath, receiptPath, waited, text
  Set fso = CreateObject("Scripting.FileSystemObject")
  logPath = FindArgument("-LogPath")
  If logPath = "" Then
    WaitForScriptStart = False
    Exit Function
  End If
  receiptPath = fso.BuildPath(fso.GetParentFolderName(logPath), "apply-attempt.json")
  waited = 0
  Do
    If fso.FileExists(receiptPath) Then
      text = ReadAllText(receiptPath)
      If InStr(text, """attemptId"":""" & attemptId & """") > 0 And _
         InStr(text, """status"":""installing""") > 0 Then
        WaitForScriptStart = True
        Exit Function
      End If
    End If
    WScript.Sleep 200
    waited = waited + 200
  Loop While waited < timeoutMs
  WaitForScriptStart = False
End Function

cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File "
hasBadArgument = False
For i = 0 To WScript.Arguments.Count - 1
  argText = WScript.Arguments(i)
  If HasControlChar(argText) Then
    hasBadArgument = True
    Exit For
  End If
  cmd = cmd & " " & QuoteArgument(argText)
Next
If WScript.Arguments.Count = 0 Then WScript.Quit 1
If hasBadArgument Then
  WriteSpawnFailureReceipt 0, "更新启动参数包含换行或制表符等控制字符，已拒绝执行"
  WScript.Quit 1
End If

' 切走工作目录：daemon 以 <AppDir>\scripts 为 cwd 启动 wscript，子进程继承这个 cwd
' 会让安装目录一直「正在使用中」，便携版 Move-Item 直接失败（报目录被占用）。
On Error Resume Next
shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")
On Error GoTo 0

' 0 = 隐藏窗口；False = 不等待（本脚本立即退出，powershell 继续在独立进程树中执行）
On Error Resume Next
Dim rc, errNum, errDesc
rc = shell.Run(cmd, 0, False)
errNum = Err.Number
errDesc = Err.Description
On Error GoTo 0
If errNum <> 0 Then
  WriteSpawnFailureReceipt errNum, errDesc
  WScript.Quit 1
End If
' rc=0 is not always a failure: confirm from the installing receipt instead.
If rc = 0 Then
  If Not WaitForScriptStart(FindArgument("-AttemptId"), 30000) Then
    WriteSpawnFailureReceipt 0, "ShellExecute did not return a valid PowerShell process id and the script did not start within 30 seconds"
    WScript.Quit 1
  End If
End If
