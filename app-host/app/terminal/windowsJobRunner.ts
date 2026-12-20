import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

import { HostStatePaths } from '../hostRuntime/hostStatePaths.js'
import type { RuntimeLaunchSpec } from '../wire/hostWire.js'
import { TerminalLaunchError } from './terminalLaunchError.js'

export interface WindowsJobStarted {
  pid: number
  startedAt: number
}

export interface WindowsJobDrainEvent {
  drained: boolean
  exitCode: number
  activeProcesses: number
  pids: number[]
  error: string | null
}

export interface WindowsJobTerminateResult {
  ok: boolean
  /** True when the owner process or pipe ended before proving ActiveProcesses == 0. */
  unproven: boolean
  activeProcesses: number
  pids: number[]
  error: string | null
}

export interface WindowsJobOwner {
  readonly wrapperLaunch: RuntimeLaunchSpec
  readonly drained: boolean
  readonly drainFailure: string | null
  awaitStarted(timeoutMs: number): Promise<WindowsJobStarted>
  awaitSettled(timeoutMs: number): Promise<void>
  terminate(timeoutMs: number): Promise<WindowsJobTerminateResult>
  dispose(): void
}

type RunnerMessage =
  | { type: 'started'; pid: number; startedAt: number }
  | { type: 'launch-error'; code: number; message: string }
  | { type: 'job-drained'; exitCode: number; killedSurvivors: boolean }
  | { type: 'job-drain-failed'; exitCode: number; activeProcesses: number; pids: number[]; error: string }
  | { type: 'terminate-result'; ok: boolean; activeProcesses: number; pids: number[]; error?: string }

/**
 * Owns a managed Windows process tree through a tiny compiled .NET Framework console wrapper that
 * creates a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, without breakaway), spawns the
 * target process suspended (`CREATE_SUSPENDED`), assigns it to the job before `ResumeThread`, and
 * communicates with `AppHost` over a private Windows named pipe.
 *
 * Why a wrapper inside ConPTY rather than post-spawn assignment:
 * - `node-pty` calls `CreateProcessW` asynchronously without `CREATE_SUSPENDED`, so a fast script
 *   can spawn detached grandchildren and exit before the Host ever learns its PID.
 * - Spawning suspended inside the wrapper closes that startup race completely, keeps `launch.env`
 *   off argv and disk (sent only over the private named pipe), and guarantees that the wrapper
 *   prints nothing to stdout/stderr so ConPTY output remains byte-for-byte pure.
 * - The wrapper monitors both the Host PID (`OpenProcess(SYNCHRONIZE)`) and pipe EOF, so an abrupt
 *   Host crash triggers `TerminateJobObject` + `KILL_ON_JOB_CLOSE` immediately.
 */
export class WindowsJobRunner {
  private static readonly compileTimeoutMsConst = 30_000
  private static readonly executablePatternConst = /^JamatJobRunner-[0-9a-f]{16}\.exe$/
  private static readonly preparedByDir = new Map<string, Promise<string>>()
  private static readonly wrapperEnvKeysConst = [
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'LOCALAPPDATA',
    'PATHEXT',
    'SystemDrive',
    'PATH',
  ] as const

  /**
   * Compiled once per source digest via Windows' built-in .NET Framework 4.x `csc.exe` into
   * `<machineRoot>/tools/job-runner/JamatJobRunner-<hash>.exe`. Zero external runtime or build
   * dependencies, compatible with both plain Node and Electron (`ELECTRON_RUN_AS_NODE`).
   */
  static readonly csharpSourceConst = `
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

public static class JamatJobRunner {
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const int JobObjectBasicAccountingInformation = 1;
  private const int JobObjectBasicProcessIdList = 3;
  private const int JobObjectAssociateCompletionPortInformation = 7;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint CTRL_C_EVENT = 0;
  private const uint CTRL_BREAK_EVENT = 1;
  private const uint INFINITE = 0xFFFFFFFF;
  private const int ERROR_MORE_DATA = 234;
  private const int RootDrainTimeoutMs = 3000;

  private delegate bool ConsoleCtrlDelegate(uint ctrlType);
  private static ConsoleCtrlDelegate s_ctrlHandler;

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
    public long TotalUserTime;
    public long TotalKernelTime;
    public long ThisPeriodTotalUserTime;
    public long ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount;
    public uint TotalProcesses;
    public uint ActiveProcesses;
    public uint TotalTerminatedProcesses;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
    public IntPtr CompletionKey;
    public IntPtr CompletionPort;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateIoCompletionPort(IntPtr fileHandle, IntPtr existingCompletionPort, UIntPtr completionKey, uint numberOfConcurrentThreads);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetQueuedCompletionStatus(IntPtr completionPort, out uint lpNumberOfBytesTransferred, out UIntPtr lpCompletionKey, out IntPtr lpOverlapped, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool PostQueuedCompletionStatus(IntPtr completionPort, uint dwNumberOfBytesTransferred, UIntPtr dwCompletionKey, IntPtr lpOverlapped);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out long lpCreationTime, out long lpExitTime, out long lpKernelTime, out long lpUserTime);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetConsoleCtrlHandler(ConsoleCtrlDelegate handlerRoutine, bool add);

  private sealed class RawWaitHandle : WaitHandle {
    public RawWaitHandle(IntPtr handle) {
      SafeWaitHandle = new SafeWaitHandle(handle, false);
    }
  }

  private static readonly object s_writeLock = new object();
  private static readonly object s_jobLock = new object();
  private static StreamWriter s_writer;
  private static JavaScriptSerializer s_json;
  private static IntPtr s_job = IntPtr.Zero;
  private static IntPtr s_iocp = IntPtr.Zero;
  private static IntPtr s_rootProcess = IntPtr.Zero;
  private static IntPtr s_hostProcess = IntPtr.Zero;
  private static readonly ManualResetEventSlim s_jobEmptyEvent = new ManualResetEventSlim(false);
  private static readonly ManualResetEventSlim s_hostLostEvent = new ManualResetEventSlim(false);
  private static readonly ManualResetEventSlim s_stopCompletedEvent = new ManualResetEventSlim(false);
  private static volatile bool s_drained = false;
  private static volatile bool s_exiting = false;
  private static volatile bool s_terminateRequested = false;

  public static int Main(string[] args) {
    string pipeName = null;
    uint hostPid = 0;
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "--pipe") pipeName = args[++i];
      else if (args[i] == "--host-pid") uint.TryParse(args[++i], out hostPid);
    }
    if (string.IsNullOrEmpty(pipeName) || hostPid == 0) return 2;

    // Keep the wrapper alive when ConPTY delivers Ctrl+C / Ctrl+Break so the child handles them normally.
    // A custom handler is not inherited as IgnoreCtrlC by child processes (unlike SetConsoleCtrlHandler(null, true)).
    s_ctrlHandler = delegate(uint ctrlType) {
      return ctrlType == CTRL_C_EVENT || ctrlType == CTRL_BREAK_EVENT;
    };
    SetConsoleCtrlHandler(s_ctrlHandler, true);

    s_json = new JavaScriptSerializer();
    s_json.MaxJsonLength = int.MaxValue;

    string shortPipe = pipeName;
    if (shortPipe.StartsWith("\\\\\\\\.\\\\pipe\\\\", StringComparison.OrdinalIgnoreCase))
      shortPipe = shortPipe.Substring(9);

    NamedPipeClientStream pipe = null;
    try {
      pipe = new NamedPipeClientStream(".", shortPipe, PipeDirection.InOut, PipeOptions.Asynchronous);
      pipe.Connect(5000);
      var reader = new StreamReader(pipe, new UTF8Encoding(false));
      s_writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true, NewLine = "\\n" };

      string launchLine = reader.ReadLine();
      if (string.IsNullOrEmpty(launchLine)) return 3;
      var launch = s_json.Deserialize<Dictionary<string, object>>(launchLine);
      string commandLine = launch.ContainsKey("commandLine") ? launch["commandLine"] as string : null;
      string cwd = launch.ContainsKey("cwd") ? launch["cwd"] as string : null;
      var envObj = launch.ContainsKey("env") ? launch["env"] as Dictionary<string, object> : null;
      if (string.IsNullOrEmpty(commandLine) || string.IsNullOrEmpty(cwd) || envObj == null) {
        SendLaunchError(87, "Invalid managed launch payload");
        return 1;
      }

      s_hostProcess = OpenProcess(SYNCHRONIZE, false, hostPid);
      if (s_hostProcess == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        SendLaunchError(err, "OpenProcess(Host PID " + hostPid + ") failed: " + Win32Message(err));
        return 1;
      }

      s_job = CreateJobObjectW(IntPtr.Zero, null);
      if (s_job == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        SendLaunchError(err, "CreateJobObjectW failed: " + Win32Message(err));
        return 1;
      }

      // KILL_ON_JOB_CLOSE only; explicitly NO BREAKAWAY_OK and NO SILENT_BREAKAWAY_OK.
      var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      int limitsSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr limitsPtr = Marshal.AllocHGlobal(limitsSize);
      try {
        Marshal.StructureToPtr(limits, limitsPtr, false);
        if (!SetInformationJobObject(s_job, JobObjectExtendedLimitInformation, limitsPtr, (uint)limitsSize)) {
          int err = Marshal.GetLastWin32Error();
          SendLaunchError(err, "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed: " + Win32Message(err));
          return 1;
        }
      } finally {
        Marshal.FreeHGlobal(limitsPtr);
      }

      s_iocp = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
      if (s_iocp == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        SendLaunchError(err, "CreateIoCompletionPort failed: " + Win32Message(err));
        return 1;
      }

      var assoc = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
        CompletionKey = s_job,
        CompletionPort = s_iocp,
      };
      int assocSize = Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT));
      IntPtr assocPtr = Marshal.AllocHGlobal(assocSize);
      try {
        Marshal.StructureToPtr(assoc, assocPtr, false);
        if (!SetInformationJobObject(s_job, JobObjectAssociateCompletionPortInformation, assocPtr, (uint)assocSize)) {
          int err = Marshal.GetLastWin32Error();
          SendLaunchError(err, "SetInformationJobObject(CompletionPort) failed: " + Win32Message(err));
          return 1;
        }
      } finally {
        Marshal.FreeHGlobal(assocPtr);
      }

      var iocpThread = new Thread(IocpLoop) { IsBackground = true };
      iocpThread.Start();

      // Match launch.env PATH for CreateProcessW executable search, while passing exact launch.env block to the child.
      string envPath = null;
      var envList = new List<KeyValuePair<string, string>>(envObj.Count);
      foreach (var entry in envObj) {
        string val = entry.Value == null ? "" : entry.Value.ToString();
        envList.Add(new KeyValuePair<string, string>(entry.Key, val));
        if (string.Equals(entry.Key, "PATH", StringComparison.OrdinalIgnoreCase)) envPath = val;
      }
      if (!string.IsNullOrEmpty(envPath)) {
        try { Environment.SetEnvironmentVariable("PATH", envPath); } catch { }
      }
      envList.Sort(delegate(KeyValuePair<string, string> a, KeyValuePair<string, string> b) {
        return StringComparer.OrdinalIgnoreCase.Compare(a.Key, b.Key);
      });

      var envBuilder = new StringBuilder();
      foreach (var pair in envList) {
        envBuilder.Append(pair.Key).Append('=').Append(pair.Value).Append('\\0');
      }
      if (envBuilder.Length == 0) envBuilder.Append('\\0');
      envBuilder.Append('\\0');
      byte[] envBytes = Encoding.Unicode.GetBytes(envBuilder.ToString());
      GCHandle envPin = GCHandle.Alloc(envBytes, GCHandleType.Pinned);
      PROCESS_INFORMATION pi;
      try {
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        var cmdBuf = new StringBuilder(commandLine);
        if (!CreateProcessW(
          null,
          cmdBuf,
          IntPtr.Zero,
          IntPtr.Zero,
          true,
          CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
          envPin.AddrOfPinnedObject(),
          cwd,
          ref si,
          out pi
        )) {
          int err = Marshal.GetLastWin32Error();
          SendLaunchError(err, "could not spawn managed process: " + Win32Message(err));
          return 1;
        }
      } finally {
        envPin.Free();
      }

      s_rootProcess = pi.hProcess;
      try {
        if (!AssignProcessToJobObject(s_job, pi.hProcess)) {
          int err = Marshal.GetLastWin32Error();
          TerminateProcess(pi.hProcess, 1);
          SendLaunchError(err, "AssignProcessToJobObject failed: " + Win32Message(err));
          return 1;
        }

        long creationFt, exitFt, kernelFt, userFt;
        if (!GetProcessTimes(pi.hProcess, out creationFt, out exitFt, out kernelFt, out userFt)) {
          int err = Marshal.GetLastWin32Error();
          TerminateProcess(pi.hProcess, 1);
          SendLaunchError(err, "GetProcessTimes failed: " + Win32Message(err));
          return 1;
        }
        long startedAtMs = (long)(DateTime.FromFileTimeUtc(creationFt) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;

        if (ResumeThread(pi.hThread) == 0xFFFFFFFF) {
          int err = Marshal.GetLastWin32Error();
          TerminateProcess(pi.hProcess, 1);
          SendLaunchError(err, "ResumeThread failed: " + Win32Message(err));
          return 1;
        }

        Send(new Dictionary<string, object> {
          { "type", "started" },
          { "pid", (int)pi.dwProcessId },
          { "startedAt", startedAtMs },
        });
      } finally {
        if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      }

      var pipeThread = new Thread(delegate() { PipeReadLoop(reader); }) { IsBackground = true };
      pipeThread.Start();

      using (var rootWait = new RawWaitHandle(s_rootProcess))
      using (var hostWait = new RawWaitHandle(s_hostProcess)) {
        var handles = new WaitHandle[] {
          rootWait,
          hostWait,
          s_hostLostEvent.WaitHandle,
          s_stopCompletedEvent.WaitHandle,
        };
        int signaled = WaitHandle.WaitAny(handles);
        if (signaled == 1 || signaled == 2) {
          // Host process died or closed the control pipe: kill the whole job immediately.
          s_exiting = true;
          lock (s_jobLock) {
            if (!s_drained && s_job != IntPtr.Zero) TerminateJobObject(s_job, 1);
          }
          return 1;
        }
        if (signaled == 3) {
          // Explicit terminate already confirmed ActiveProcesses == 0.
          s_exiting = true;
          WaitForSingleObject(s_rootProcess, 200);
          uint code = 1;
          GetExitCodeProcess(s_rootProcess, out code);
          return unchecked((int)code);
        }

        // signaled == 0: root process exited.
        uint rootExitCode = 0;
        GetExitCodeProcess(s_rootProcess, out rootExitCode);
        lock (s_jobLock) {
          if (s_drained) {
            s_exiting = true;
            return unchecked((int)rootExitCode);
          }
          // If an explicit terminate is keeping the job open for retry after a refusal, wait for stop/host.
          if (!s_terminateRequested) {
            DrainOnNaturalRootExit(rootExitCode);
            s_exiting = true;
            return unchecked((int)rootExitCode);
          }
        }

        // A terminate request previously refused; keep the job open so retry Stop can re-check or terminate.
        WaitHandle.WaitAny(new WaitHandle[] { hostWait, s_hostLostEvent.WaitHandle, s_stopCompletedEvent.WaitHandle });
        s_exiting = true;
        lock (s_jobLock) {
          if (!s_drained && s_job != IntPtr.Zero) TerminateJobObject(s_job, 1);
        }
        return unchecked((int)rootExitCode);
      }
    } catch {
      return 1;
    } finally {
      s_exiting = true;
      CleanupHandles();
      if (pipe != null) {
        try { pipe.Dispose(); } catch { }
      }
    }
  }

  private static void IocpLoop() {
    while (true) {
      uint bytes;
      UIntPtr key;
      IntPtr overlapped;
      if (!GetQueuedCompletionStatus(s_iocp, out bytes, out key, out overlapped, INFINITE)) return;
      if (key == UIntPtr.Zero) return;
      if (bytes == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) {
        s_jobEmptyEvent.Set();
      }
    }
  }

  private static void PipeReadLoop(StreamReader reader) {
    try {
      string line;
      while ((line = reader.ReadLine()) != null) {
        if (string.IsNullOrWhiteSpace(line)) continue;
        Dictionary<string, object> msg;
        try { msg = s_json.Deserialize<Dictionary<string, object>>(line); }
        catch { continue; }
        string type = msg != null && msg.ContainsKey("type") ? msg["type"] as string : null;
        if (type == "terminate") {
          int timeoutMs = 3000;
          if (msg.ContainsKey("timeoutMs") && msg["timeoutMs"] != null) {
            try { timeoutMs = Convert.ToInt32(msg["timeoutMs"]); } catch { timeoutMs = 3000; }
          }
          if (timeoutMs < 100) timeoutMs = 100;
          HandleTerminate(timeoutMs);
        }
      }
    } catch {
      // Pipe error treated as host loss below.
    } finally {
      if (!s_exiting && !s_drained) s_hostLostEvent.Set();
    }
  }

  private static void HandleTerminate(int timeoutMs) {
    lock (s_jobLock) {
      s_terminateRequested = true;
      if (s_drained) {
        Send(new Dictionary<string, object> {
          { "type", "terminate-result" },
          { "ok", true },
          { "activeProcesses", 0 },
          { "pids", new int[0] },
        });
        return;
      }

      uint active;
      string queryError;
      if (TryQueryActiveProcesses(out active, out queryError) && active == 0) {
        MarkDrainedAndNotify(false);
        return;
      }

      if (!TerminateJobObject(s_job, 1)) {
        int err = Marshal.GetLastWin32Error();
        uint remaining = 0;
        string ignored;
        TryQueryActiveProcesses(out remaining, out ignored);
        int[] pids = QueryProcessIds();
        Send(new Dictionary<string, object> {
          { "type", "terminate-result" },
          { "ok", false },
          { "activeProcesses", (int)remaining },
          { "pids", pids },
          { "error", "TerminateJobObject failed (win32 error " + err + "): " + Win32Message(err) },
        });
        return;
      }

      string waitError;
      uint stillActive;
      if (WaitForJobEmpty(timeoutMs, out stillActive, out waitError)) {
        MarkDrainedAndNotify(true);
      } else {
        int[] pids = QueryProcessIds();
        string errText = !string.IsNullOrEmpty(waitError)
          ? waitError
          : ("Managed job still has " + stillActive + " active process(es)" + (pids.Length > 0 ? ": PID " + string.Join(", ", pids) : ""));
        Send(new Dictionary<string, object> {
          { "type", "terminate-result" },
          { "ok", false },
          { "activeProcesses", (int)stillActive },
          { "pids", pids },
          { "error", errText },
        });
      }
    }
  }

  private static void MarkDrainedAndNotify(bool killedSurvivors) {
    s_drained = true;
    uint exitCode = 1;
    WaitForSingleObject(s_rootProcess, 200);
    GetExitCodeProcess(s_rootProcess, out exitCode);
    Send(new Dictionary<string, object> {
      { "type", "job-drained" },
      { "exitCode", unchecked((int)exitCode) },
      { "killedSurvivors", killedSurvivors },
    });
    Send(new Dictionary<string, object> {
      { "type", "terminate-result" },
      { "ok", true },
      { "activeProcesses", 0 },
      { "pids", new int[0] },
    });
    s_stopCompletedEvent.Set();
  }

  private static void DrainOnNaturalRootExit(uint rootExitCode) {
    uint active;
    string queryError;
    if (!TryQueryActiveProcesses(out active, out queryError)) {
      TerminateJobObject(s_job, 1);
      Send(new Dictionary<string, object> {
        { "type", "job-drain-failed" },
        { "exitCode", unchecked((int)rootExitCode) },
        { "activeProcesses", -1 },
        { "pids", new int[0] },
        { "error", queryError },
      });
      return;
    }

    if (active == 0) {
      s_drained = true;
      Send(new Dictionary<string, object> {
        { "type", "job-drained" },
        { "exitCode", unchecked((int)rootExitCode) },
        { "killedSurvivors", false },
      });
      return;
    }

    if (!TerminateJobObject(s_job, 1)) {
      int err = Marshal.GetLastWin32Error();
      int[] pids = QueryProcessIds();
      Send(new Dictionary<string, object> {
        { "type", "job-drain-failed" },
        { "exitCode", unchecked((int)rootExitCode) },
        { "activeProcesses", (int)active },
        { "pids", pids },
        { "error", "TerminateJobObject failed after root exit (win32 error " + err + "): " + Win32Message(err) },
      });
      return;
    }

    string waitError;
    uint remaining;
    if (WaitForJobEmpty(RootDrainTimeoutMs, out remaining, out waitError)) {
      s_drained = true;
      Send(new Dictionary<string, object> {
        { "type", "job-drained" },
        { "exitCode", unchecked((int)rootExitCode) },
        { "killedSurvivors", true },
      });
    } else {
      int[] pids = QueryProcessIds();
      string errText = !string.IsNullOrEmpty(waitError)
        ? waitError
        : ("Managed job still has " + remaining + " active process(es) after root exit" + (pids.Length > 0 ? ": PID " + string.Join(", ", pids) : ""));
      Send(new Dictionary<string, object> {
        { "type", "job-drain-failed" },
        { "exitCode", unchecked((int)rootExitCode) },
        { "activeProcesses", (int)remaining },
        { "pids", pids },
        { "error", errText },
      });
    }
  }

  private static bool WaitForJobEmpty(int timeoutMs, out uint remaining, out string error) {
    error = null;
    remaining = 0;
    var sw = Stopwatch.StartNew();
    while (true) {
      if (!TryQueryActiveProcesses(out remaining, out error)) return false;
      if (remaining == 0) return true;
      long left = timeoutMs - sw.ElapsedMilliseconds;
      if (left <= 0) return false;
      int waitSlice = left < 50 ? (int)left : 50;
      s_jobEmptyEvent.Wait(waitSlice);
    }
  }

  private static bool TryQueryActiveProcesses(out uint active, out string error) {
    active = 0;
    error = null;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
    IntPtr ptr = Marshal.AllocHGlobal(size);
    try {
      uint returned;
      if (!QueryInformationJobObject(s_job, JobObjectBasicAccountingInformation, ptr, (uint)size, out returned)) {
        int err = Marshal.GetLastWin32Error();
        error = "QueryInformationJobObject(Accounting) failed (win32 error " + err + "): " + Win32Message(err);
        return false;
      }
      var info = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(ptr, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
      active = info.ActiveProcesses;
      return true;
    } finally {
      Marshal.FreeHGlobal(ptr);
    }
  }

  private static int[] QueryProcessIds() {
    int capacity = 64;
    for (int attempt = 0; attempt < 4; attempt++) {
      int size = 8 + capacity * IntPtr.Size;
      IntPtr ptr = Marshal.AllocHGlobal(size);
      try {
        uint returned;
        if (QueryInformationJobObject(s_job, JobObjectBasicProcessIdList, ptr, (uint)size, out returned)) {
          uint count = (uint)Marshal.ReadInt32(ptr, 4);
          var result = new int[count];
          for (int i = 0; i < (int)count; i++) {
            result[i] = (int)Marshal.ReadIntPtr(ptr, 8 + i * IntPtr.Size).ToInt64();
          }
          return result;
        }
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_MORE_DATA) return new int[0];
        uint needed = (uint)Marshal.ReadInt32(ptr, 0);
        capacity = (int)Math.Max((long)capacity * 2, (long)needed + 16);
      } finally {
        Marshal.FreeHGlobal(ptr);
      }
    }
    return new int[0];
  }

  private static void SendLaunchError(int code, string message) {
    Send(new Dictionary<string, object> {
      { "type", "launch-error" },
      { "code", code },
      { "message", message },
    });
  }

  private static void Send(Dictionary<string, object> payload) {
    lock (s_writeLock) {
      if (s_writer == null) return;
      try { s_writer.WriteLine(s_json.Serialize(payload)); } catch { }
    }
  }

  private static string Win32Message(int code) {
    return new Win32Exception(code).Message;
  }

  private static void CleanupHandles() {
    if (s_iocp != IntPtr.Zero) {
      PostQueuedCompletionStatus(s_iocp, 0, UIntPtr.Zero, IntPtr.Zero);
      CloseHandle(s_iocp);
      s_iocp = IntPtr.Zero;
    }
    if (s_job != IntPtr.Zero) {
      CloseHandle(s_job);
      s_job = IntPtr.Zero;
    }
    if (s_rootProcess != IntPtr.Zero) {
      CloseHandle(s_rootProcess);
      s_rootProcess = IntPtr.Zero;
    }
    if (s_hostProcess != IntPtr.Zero) {
      CloseHandle(s_hostProcess);
      s_hostProcess = IntPtr.Zero;
    }
  }
}
`

  static executableFileName(): string {
    const digest = createHash('sha256').update(WindowsJobRunner.csharpSourceConst).digest('hex').slice(0, 16)
    return `JamatJobRunner-${digest}.exe`
  }

  static defaultToolsDirectory(): string {
    return join(HostStatePaths.machineRoot(), 'tools', 'job-runner')
  }

  /** Best-effort warm-up at Host start so the first managed launch does not wait on csc.exe. */
  static warmUp(toolsDirectory = WindowsJobRunner.defaultToolsDirectory()): Promise<string | null> {
    if (process.platform !== 'win32') return Promise.resolve(null)
    return WindowsJobRunner.ensureExecutable(toolsDirectory).catch(() => null)
  }

  static ensureExecutable(toolsDirectory = WindowsJobRunner.defaultToolsDirectory()): Promise<string> {
    if (process.platform !== 'win32')
      return Promise.reject(new Error('WindowsJobRunner is only supported on Windows'))
    const existing = WindowsJobRunner.preparedByDir.get(toolsDirectory)
    if (existing) return existing
    const preparing = WindowsJobRunner.prepareExecutable(toolsDirectory).catch((error) => {
      WindowsJobRunner.preparedByDir.delete(toolsDirectory)
      throw error
    })
    WindowsJobRunner.preparedByDir.set(toolsDirectory, preparing)
    return preparing
  }

  /**
   * Matches `node-pty`'s `argsToCommandLine` (MSVCRT quoting) so `cmd.exe` and direct executables
   * receive the exact same Win32 command line through the Job Object wrapper as without it.
   */
  static argsToCommandLine(file: string, args: readonly string[]): string {
    const argv = [file, ...args]
    let result = ''
    for (let argIndex = 0; argIndex < argv.length; argIndex += 1) {
      if (argIndex > 0) result += ' '
      const arg = argv[argIndex]
      const hasLopsidedEnclosingQuote = (arg[0] !== '"') !== (arg[arg.length - 1] !== '"')
      const hasNoEnclosingQuotes = arg[0] !== '"' && arg[arg.length - 1] !== '"'
      const quote = arg === ''
        || ((arg.includes(' ') || arg.includes('\t'))
          && arg.length > 1
          && (hasLopsidedEnclosingQuote || hasNoEnclosingQuotes))
      if (quote) result += '"'
      let backslashes = 0
      for (let i = 0; i < arg.length; i += 1) {
        const ch = arg[i]
        if (ch === '\\') backslashes += 1
        else if (ch === '"') {
          result += '\\'.repeat(backslashes * 2 + 1)
          result += '"'
          backslashes = 0
        } else {
          result += '\\'.repeat(backslashes)
          backslashes = 0
          result += ch
        }
      }
      if (quote) {
        result += '\\'.repeat(backslashes * 2)
        result += '"'
      } else
        result += '\\'.repeat(backslashes)
    }
    return result
  }

  static async createOwner(
    launch: RuntimeLaunchSpec,
    options: { toolsDirectory?: string; onDrain?: (event: WindowsJobDrainEvent) => void } = {},
  ): Promise<WindowsJobOwner> {
    let exePath: string
    try {
      exePath = await WindowsJobRunner.ensureExecutable(options.toolsDirectory)
    } catch (error) {
      throw new TerminalLaunchError(
        `could not prepare Windows Job Object runner: ${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }
    const pipeName = `\\\\.\\pipe\\jamat-v3-job-${process.pid}-${randomBytes(16).toString('hex')}`
    const owner = new WindowsJobOwnerSession(exePath, pipeName, launch, options.onDrain)
    try {
      await owner.listen()
    } catch (error) {
      owner.dispose()
      throw new TerminalLaunchError(
        `could not open Windows Job Object control pipe: ${error instanceof Error ? error.message : String(error)}`,
        error,
      )
    }
    return owner
  }

  static minimalWrapperEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const result: Record<string, string> = {}
    const wanted = new Set(WindowsJobRunner.wrapperEnvKeysConst.map((key) => key.toLowerCase()))
    for (const [key, value] of Object.entries(baseEnv))
      if (wanted.has(key.toLowerCase()) && typeof value === 'string' && value.length > 0)
        result[key] = value
    return result
  }

  private static async prepareExecutable(toolsDirectory: string): Promise<string> {
    const target = join(toolsDirectory, WindowsJobRunner.executableFileName())
    if (await WindowsJobRunner.isFile(target)) return target
    await mkdir(toolsDirectory, { recursive: true })
    const csc = WindowsJobRunner.findCsc()
    const stamp = `${process.pid}.${randomBytes(4).toString('hex')}`
    const sourceFile = join(toolsDirectory, `JamatJobRunner.${stamp}.cs`)
    const tempExe = `${target}.${stamp}.tmp.exe`
    try {
      await writeFile(sourceFile, WindowsJobRunner.csharpSourceConst, 'utf8')
      await WindowsJobRunner.runCsc(csc, sourceFile, tempExe)
      try {
        await rename(tempExe, target)
      } catch (error) {
        if (!await WindowsJobRunner.isFile(target)) throw error
      }
    } finally {
      await WindowsJobRunner.unlinkQuietly(sourceFile)
      await WindowsJobRunner.unlinkQuietly(tempExe)
    }
    const current = WindowsJobRunner.executableFileName()
    try {
      for (const name of await readdir(toolsDirectory))
        if (WindowsJobRunner.executablePatternConst.test(name) && name !== current)
          await WindowsJobRunner.unlinkQuietly(join(toolsDirectory, name))
    } catch { /* Stale helpers locked by another Host stay until a later start. */ }
    return target
  }

  private static findCsc(): string {
    const winDir = process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows'
    const candidates = [
      join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ]
    for (const candidate of candidates)
      if (existsSync(candidate)) return candidate
    throw new Error(`Windows .NET Framework C# compiler (csc.exe) not found under ${winDir}\\Microsoft.NET`)
  }

  private static runCsc(csc: string, sourceFile: string, outputExe: string): Promise<void> {
    const frameworkDir = join(csc, '..')
    const webExt = join(frameworkDir, 'System.Web.Extensions.dll')
    const args = [
      '/nologo',
      '/optimize+',
      '/target:exe',
      '/platform:anycpu',
      `/r:${webExt}`,
      `/out:${outputExe}`,
      sourceFile,
    ]
    return new Promise((resolve, reject) => {
      const child = execFile(csc, args, { windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
        clearTimeout(deadline)
        if (error === null) resolve()
        else {
          const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n')
          reject(new Error(detail || error.message))
        }
      })
      const deadline = setTimeout(() => {
        child.kill()
        reject(new Error(`csc.exe timed out after ${WindowsJobRunner.compileTimeoutMsConst} ms`))
      }, WindowsJobRunner.compileTimeoutMsConst)
    })
  }

  private static async isFile(path: string): Promise<boolean> {
    try { return (await stat(path)).isFile() }
    catch { return false }
  }

  private static async unlinkQuietly(path: string): Promise<void> {
    try { await unlink(path) } catch {}
  }

  /** Used only by tests to reset the in-process executable cache after setting a custom state dir. */
  static resetCacheForTests(): void {
    WindowsJobRunner.preparedByDir.clear()
  }

  static ensureToolsDirSync(toolsDirectory = WindowsJobRunner.defaultToolsDirectory()): void {
    mkdirSync(toolsDirectory, { recursive: true })
  }
}

class WindowsJobOwnerSession implements WindowsJobOwner {
  readonly wrapperLaunch: RuntimeLaunchSpec
  private readonly pipeName: string
  private readonly targetLaunch: RuntimeLaunchSpec
  private readonly onDrain: ((event: WindowsJobDrainEvent) => void) | undefined
  private readonly server: Server
  private socket: Socket | null = null
  private buffer = ''
  private connected = false
  private closed = false
  private disposed = false
  private startedResult: WindowsJobStarted | null = null
  private launchFailure: Error | null = null
  private drainedValue = false
  private drainFailureValue: string | null = null
  private startWaiter: { resolve: (started: WindowsJobStarted) => void; reject: (error: Error) => void } | null = null
  private terminateWaiter: { resolve: (result: WindowsJobTerminateResult) => void; timer: ReturnType<typeof setTimeout> } | null = null
  private settleWaiters: Array<() => void> = []

  constructor(
    exePath: string,
    pipeName: string,
    launch: RuntimeLaunchSpec,
    onDrain?: (event: WindowsJobDrainEvent) => void,
  ) {
    this.pipeName = pipeName
    this.targetLaunch = launch
    this.onDrain = onDrain
    this.wrapperLaunch = {
      command: exePath,
      args: ['--pipe', pipeName, '--host-pid', String(process.pid)],
      cwd: launch.cwd,
      env: WindowsJobRunner.minimalWrapperEnv(),
      cols: launch.cols,
      rows: launch.rows,
      stopDescendants: false,
    }
    this.server = createServer((socket) => this.onConnection(socket))
  }

  get drained(): boolean {
    return this.drainedValue
  }

  get drainFailure(): string | null {
    return this.drainFailureValue
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => { reject(error) }
      this.server.once('error', onError)
      this.server.listen(this.pipeName, () => {
        this.server.off('error', onError)
        resolve()
      })
    })
  }

  awaitStarted(timeoutMs: number): Promise<WindowsJobStarted> {
    if (this.startedResult !== null) return Promise.resolve(this.startedResult)
    if (this.launchFailure !== null) return Promise.reject(this.launchFailure)
    if (this.closed)
      return Promise.reject(new TerminalLaunchError('Windows Job Object runner exited before reporting the managed process'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.startWaiter = null
        reject(new TerminalLaunchError(`Windows Job Object runner did not start the managed process within ${timeoutMs} ms`))
      }, timeoutMs)
      this.startWaiter = {
        resolve: (started) => { clearTimeout(timer); resolve(started) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      }
    })
  }

  awaitSettled(timeoutMs: number): Promise<void> {
    if (this.drainedValue || this.drainFailureValue !== null || this.closed) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this.settleWaiters = this.settleWaiters.filter((waiter) => waiter !== done)
        resolve()
      }, timeoutMs)
      this.settleWaiters.push(done)
    })
  }

  terminate(timeoutMs: number): Promise<WindowsJobTerminateResult> {
    if (this.drainedValue)
      return Promise.resolve({ ok: true, unproven: false, activeProcesses: 0, pids: [], error: null })
    if (this.drainFailureValue !== null && this.closed)
      return Promise.resolve({ ok: false, unproven: true, activeProcesses: -1, pids: [], error: this.drainFailureValue })
    if (this.closed || this.socket === null || this.socket.destroyed)
      return Promise.resolve({
        ok: false,
        unproven: true,
        activeProcesses: -1,
        pids: [],
        error: 'Windows Job Object runner disconnected before confirming all processes exited',
      })
    if (this.terminateWaiter !== null) {
      clearTimeout(this.terminateWaiter.timer)
      this.terminateWaiter = null
    }
    return new Promise((resolve) => {
      const deadlineMs = timeoutMs + 1_500
      const timer = setTimeout(() => {
        this.terminateWaiter = null
        resolve({
          ok: false,
          unproven: true,
          activeProcesses: -1,
          pids: [],
          error: `Windows Job Object termination did not confirm within ${timeoutMs} ms`,
        })
      }, deadlineMs)
      this.terminateWaiter = {
        resolve: (result) => { clearTimeout(timer); resolve(result) },
        timer,
      }
      try {
        this.socket!.write(`${JSON.stringify({ type: 'terminate', timeoutMs })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.terminateWaiter = null
        resolve({
          ok: false,
          unproven: true,
          activeProcesses: -1,
          pids: [],
          error: `Failed to send terminate command to Windows Job Object runner: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closed = true
    if (this.terminateWaiter !== null) {
      clearTimeout(this.terminateWaiter.timer)
      const waiter = this.terminateWaiter
      this.terminateWaiter = null
      waiter.resolve({
        ok: this.drainedValue,
        unproven: !this.drainedValue,
        activeProcesses: this.drainedValue ? 0 : -1,
        pids: [],
        error: this.drainedValue ? null : 'Windows Job Object runner disposed before confirming termination',
      })
    }
    if (this.startWaiter !== null) {
      const waiter = this.startWaiter
      this.startWaiter = null
      waiter.reject(new TerminalLaunchError('Windows Job Object runner disposed before starting the managed process'))
    }
    try { this.socket?.destroy() } catch {}
    this.socket = null
    try { this.server.close() } catch {}
    this.notifySettled()
  }

  private onConnection(socket: Socket): void {
    if (this.connected || this.disposed) {
      socket.destroy()
      return
    }
    this.connected = true
    this.socket = socket
    // Stop listening immediately so no second client can attach to this runtime's control pipe.
    try { this.server.close() } catch {}
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => this.onData(chunk))
    socket.on('error', () => this.onClose())
    socket.on('close', () => this.onClose())

    const commandLine = WindowsJobRunner.argsToCommandLine(this.targetLaunch.command, this.targetLaunch.args)
    const payload = JSON.stringify({
      type: 'launch',
      commandLine,
      cwd: this.targetLaunch.cwd,
      env: this.targetLaunch.env,
    })
    try {
      socket.write(`${payload}\n`)
    } catch (error) {
      this.failLaunch(new TerminalLaunchError(
        `could not send launch spec to Windows Job Object runner: ${error instanceof Error ? error.message : String(error)}`,
        error,
      ))
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index !== -1) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length > 0) this.handleLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let parsed: RunnerMessage
    try { parsed = JSON.parse(line) as RunnerMessage }
    catch { return }
    if (parsed.type === 'started') {
      if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 || !Number.isSafeInteger(parsed.startedAt)) {
        this.failLaunch(new TerminalLaunchError('Windows Job Object runner returned invalid process identity'))
        return
      }
      this.startedResult = { pid: parsed.pid, startedAt: parsed.startedAt }
      const waiter = this.startWaiter
      this.startWaiter = null
      waiter?.resolve(this.startedResult)
    } else if (parsed.type === 'launch-error') {
      this.failLaunch(new TerminalLaunchError(parsed.message || `could not spawn ${this.targetLaunch.command}`))
    } else if (parsed.type === 'job-drained') {
      this.drainedValue = true
      this.drainFailureValue = null
      this.onDrain?.({
        drained: true,
        exitCode: parsed.exitCode,
        activeProcesses: 0,
        pids: [],
        error: null,
      })
      this.notifySettled()
    } else if (parsed.type === 'job-drain-failed') {
      this.drainedValue = false
      this.drainFailureValue = parsed.error || 'Managed job failed to drain after root exit'
      this.onDrain?.({
        drained: false,
        exitCode: parsed.exitCode,
        activeProcesses: parsed.activeProcesses,
        pids: Array.isArray(parsed.pids) ? parsed.pids : [],
        error: this.drainFailureValue,
      })
      this.notifySettled()
    } else if (parsed.type === 'terminate-result') {
      if (parsed.ok) {
        this.drainedValue = true
        this.drainFailureValue = null
      }
      const waiter = this.terminateWaiter
      this.terminateWaiter = null
      waiter?.resolve({
        ok: parsed.ok,
        unproven: false,
        activeProcesses: parsed.activeProcesses,
        pids: Array.isArray(parsed.pids) ? parsed.pids : [],
        error: parsed.error ?? null,
      })
    } else
      throw new Error(`Unknown WindowsJobRunner message: ${JSON.stringify(parsed)}`)
  }

  private onClose(): void {
    if (this.closed) return
    this.closed = true
    if (this.startedResult === null && this.launchFailure === null)
      this.failLaunch(new TerminalLaunchError('Windows Job Object runner exited before reporting the managed process'))
    if (this.terminateWaiter !== null) {
      const waiter = this.terminateWaiter
      this.terminateWaiter = null
      waiter.resolve(this.drainedValue
        ? { ok: true, unproven: false, activeProcesses: 0, pids: [], error: null }
        : {
            ok: false,
            unproven: true,
            activeProcesses: -1,
            pids: [],
            error: this.drainFailureValue ?? 'Windows Job Object runner exited before confirming all processes ended',
          })
    }
    this.notifySettled()
  }

  private notifySettled(): void {
    for (const waiter of this.settleWaiters.splice(0)) waiter()
  }

  private failLaunch(error: Error): void {
    if (this.launchFailure !== null) return
    this.launchFailure = error
    const waiter = this.startWaiter
    this.startWaiter = null
    waiter?.reject(error)
  }
}
