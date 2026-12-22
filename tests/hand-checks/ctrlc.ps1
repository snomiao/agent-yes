# Ctrl+C in a cmd.exe console window, for check H9 (tests/hand-checks/checks.sh).
#
#   powershell -File ctrlc.ps1 -Mode start -Line "<command>" -Dir <dir> -PidFile <file>
#     opens a new console window running `cmd.exe /d /k <command>` in <dir>
#     and writes the pid of that cmd.exe to <file>. In between, this script
#     runs once more in the new window (-Mode inner) and switches Ctrl+C on
#     there: a process inherits "ignore Ctrl+C" from the one that starts it,
#     and the runner's steps may run with it set;
#   powershell -File ctrlc.ps1 -Mode send -TargetPid <pid> -Out <file>
#     attaches to that window's console, presses Ctrl+C there (the event goes
#     to every process of the console; this one ignores it), waits 6 s, and
#     writes the text of the window, up to the cursor's line, to <file>, and
#     whether the key press was sent to <file>.status.
param(
  [string]$Mode,
  [string]$Line,
  [string]$Dir,
  [string]$PidFile,
  [int]$TargetPid,
  [string]$Out
)
$ErrorActionPreference = "Stop"

if ($Mode -eq "start") {
  $self = $MyInvocation.MyCommand.Path
  Start-Process -FilePath powershell -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$self`"", "-Mode", "inner", "-Line", "`"$Line`"", "-Dir", "`"$Dir`"", "-PidFile", "`"$PidFile`"") -WorkingDirectory $Dir | Out-Null
  for ($i = 0; $i -lt 600 -and -not (Test-Path $PidFile); $i++) { Start-Sleep -Milliseconds 200 }
  exit 0
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HcConsole {
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public short L; public short T; public short R; public short B; }
  [StructLayout(LayoutKind.Sequential)] public struct INFO { public COORD Size; public COORD Cursor; public ushort Attr; public RECT Window; public COORD Max; }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetConsoleScreenBufferInfo(IntPtr h, out INFO info);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool ReadConsoleOutputCharacterW(IntPtr h, [Out] char[] buf, uint len, COORD at, out uint read);
  public static string Screen() {
    IntPtr h = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    INFO info;
    if (!GetConsoleScreenBufferInfo(h, out info)) return "screen-unreadable " + Marshal.GetLastWin32Error();
    var all = new StringBuilder();
    for (short y = 0; y <= info.Cursor.Y; y++) {
      var row = new char[info.Size.X];
      uint read = 0;
      COORD at; at.X = 0; at.Y = y;
      ReadConsoleOutputCharacterW(h, row, (uint)info.Size.X, at, out read);
      all.Append(new string(row, 0, (int)Math.Min(read, (uint)row.Length)).TrimEnd()).Append("\n");
    }
    return all.ToString();
  }
}
"@

if ($Mode -eq "inner") {
  # In the new window: Ctrl+C on for this process and what it starts.
  [HcConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $false) | Out-Null
  $p = Start-Process -FilePath $env:ComSpec -ArgumentList "/d /k $Line" -WorkingDirectory $Dir -NoNewWindow -PassThru
  Set-Content -Path $PidFile -Value $p.Id -Encoding ascii
  # Out of the way: the window belongs to cmd.exe now.
  [HcConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
  $p.WaitForExit()
  exit 0
}

[HcConsole]::FreeConsole() | Out-Null
if (-not [HcConsole]::AttachConsole([uint32]$TargetPid)) {
  Set-Content -Path $Out -Value ("attach-failed " + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) -Encoding utf8
  exit 2
}
[HcConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
$sent = [HcConsole]::GenerateConsoleCtrlEvent(0, 0)
$err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
Set-Content -Path "$Out.status" -Value "sent=$sent error=$err" -Encoding ascii
Start-Sleep -Seconds 6
Set-Content -Path $Out -Value ([HcConsole]::Screen()) -Encoding utf8
[HcConsole]::FreeConsole() | Out-Null
exit 0
