import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";

const WIN32_JOB_RUNNER_CS = String.raw`using System;
using System.IO;
using System.Threading;
using System.Diagnostics;
using System.Globalization;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class DsWinJobRunner {
  private const uint CREATE_SUSPENDED = 0x00000004;
  private const uint CREATE_NO_WINDOW = 0x08000000;
  private const uint STARTF_USESTDHANDLES = 0x00000100;
  private const int STD_OUTPUT_HANDLE = -11;
  private const int STD_ERROR_HANDLE = -12;
  private const uint WAIT_OBJECT_0 = 0x00000000;
  private const int JobObjectBasicProcessIdList = 3;
  private const int JobObjectExtendedLimitInformation = 9;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  private const uint GENERIC_READ = 0x80000000;
  private const uint FILE_SHARE_READ = 1;
  private const uint FILE_SHARE_WRITE = 2;
  private const uint OPEN_EXISTING = 3;
  private const uint GENERIC_WRITE = 0x40000000;
  private const uint CREATE_NEW = 1;
  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;
  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] private struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public uint dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }
  [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEXW lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr hThread);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);
  private static string QuoteArg(string a) {
    StringBuilder sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    for (int i = 0; i < a.Length; i++) {
      char c = a[i];
      if (c == '\\') { bs++; }
      else if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { if (bs > 0) { sb.Append('\\', bs); bs = 0; } sb.Append(c); }
    }
    if (bs > 0) sb.Append('\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }
  private static string ToLongPath(string p) {
    if (p.Length < 240 || p.StartsWith("\\\\?\\")) return p;
    if (p.StartsWith("\\\\")) return "\\\\?\\UNC\\" + p.Substring(2);
    if (p.Length >= 3 && p[1] == ':' && p[2] == '\\') return "\\\\?\\" + p;
    return p;
  }
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
  const int PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2000D;
  const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x20002;
  const int JobObjectBasicAccountingInformation = 1;
  const int Budget = 5000;
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEXW { public STARTUPINFO si; public IntPtr attributes; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long start, out long end, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr sa, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  static readonly IntPtr Z = IntPtr.Zero;
  static readonly ManualResetEvent stop = new ManualResetEvent(false);
  static readonly ManualResetEvent inputDone = new ManualResetEvent(false);
  static volatile int inputError;
  static IntPtr job, input, writer;
  static PROCESS_INFORMATION pi;
  static bool created, member, signaled, terminated, accounting, complete;
  static uint active, assigned, returned;
  static string ids = "", payload = "null", reason = "not-started", stopReason = "refused";
  static int error, spawnError, queryError;
  static long wrapperFt, childFt, elapsed;
  static void Check(bool ok) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  static void Close(ref IntPtr h) {
    if (h != Z && h != new IntPtr(-1)) CloseHandle(h);
    h = Z;
  }
  static long Creation(IntPtr h) {
    long start, end, kernel, user;
    Check(GetProcessTimes(h, out start, out end, out kernel, out user));
    if (start <= 0) throw new Win32Exception(13);
    return start;
  }
  static byte[] ReadExact(Stream stream, int size) {
    byte[] bytes = new byte[size];
    for (int i = 0; i < size;) {
      int n = stream.Read(bytes, i, size - i);
      if (n == 0) throw new EndOfStreamException();
      i += n;
    }
    return bytes;
  }
  static void Background(ThreadStart action) {
    Thread t = new Thread(action);
    t.IsBackground = true;
    t.Start();
  }
  static void Feed(byte[] bytes) {
    try {
      uint n;
      if (!WriteFile(writer, bytes, (uint)bytes.Length, out n, Z)) {
        int e = Marshal.GetLastWin32Error();
        if (e != 109 && e != 232) inputError = e;
      } else if (n != bytes.Length) inputError = 29;
    } finally {
      Close(ref writer);
      inputDone.Set();
      if (inputError != 0) stop.Set();
    }
  }
  static void Launch(string[] args, byte[] data) {
    job = CreateJobObjectW(Z, null);
    Check(job != Z);
    bool inside;
    Check(IsProcessInJob(GetCurrentProcess(), job, out inside));
    if (inside) throw new Win32Exception(13);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(info);
    IntPtr limits = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, limits, false);
      Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation, limits, (uint)size));
    } finally { Marshal.FreeHGlobal(limits); }
    if (data != null) Check(CreatePipe(out input, out writer, Z, 0));
    else {
      input = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, Z, OPEN_EXISTING, 0, Z);
      Check(input != new IntPtr(-1));
    }
    STARTUPINFOEXW ex = new STARTUPINFOEXW();
    ex.si.cb = Marshal.SizeOf(ex);
    ex.si.dwFlags = STARTF_USESTDHANDLES;
    ex.si.hStdInput = input;
    ex.si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    ex.si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    IntPtr bytes = Z;
    InitializeProcThreadAttributeList(Z, 2, 0, ref bytes);
    Check(bytes.ToInt64() > 0);
    ex.attributes = Marshal.AllocHGlobal(bytes);
    IntPtr values = Marshal.AllocHGlobal(4 * IntPtr.Size);
    bool initialized = false;
    try {
      Check(InitializeProcThreadAttributeList(ex.attributes, 2, 0, ref bytes));
      initialized = true;
      IntPtr[] handles = { input, ex.si.hStdOutput, ex.si.hStdError };
      foreach (IntPtr h in handles) Check(SetHandleInformation(h, 1, 1));
      Marshal.Copy(handles, 0, values, 3);
      IntPtr jobList = IntPtr.Add(values, 3 * IntPtr.Size);
      Marshal.WriteIntPtr(jobList, job);
      Check(UpdateProcThreadAttribute(ex.attributes, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_HANDLE_LIST), values, new IntPtr(3 * IntPtr.Size), Z, Z));
      Check(UpdateProcThreadAttribute(ex.attributes, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_JOB_LIST), jobList, new IntPtr(IntPtr.Size), Z, Z));
      StringBuilder cmd = new StringBuilder(QuoteArg(args[2]));
      for (int i = 3; i < args.Length; i++) cmd.Append(' ').Append(QuoteArg(args[i]));
      if (stop.WaitOne(0)) { stopReason = "cancel"; return; }
      Check(CreateProcessW(ToLongPath(args[1]), cmd, Z, Z, true, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW, Z, null, ref ex, out pi));
      created = true;
    } finally {
      if (initialized) DeleteProcThreadAttributeList(ex.attributes);
      Marshal.FreeHGlobal(ex.attributes);
      Marshal.FreeHGlobal(values);
      Close(ref input);
    }
    childFt = Creation(pi.hProcess);
    Check(IsProcessInJob(pi.hProcess, job, out member));
    if (!member || childFt < wrapperFt) throw new Win32Exception(13);
    stopReason = "cancel";
    if (stop.WaitOne(0)) return;
    uint suspended = ResumeThread(pi.hThread);
    Check(suspended != uint.MaxValue);
    if (suspended != 1) throw new Win32Exception(13);
    Close(ref pi.hThread);
    if (data != null) Background(delegate { Feed(data); });
    while (!stop.WaitOne(0)) {
      uint state = WaitForSingleObject(pi.hProcess, 25);
      if (state == 258) continue;
      Check(state == WAIT_OBJECT_0);
      uint code;
      Check(GetExitCodeProcess(pi.hProcess, out code));
      payload = code.ToString(CultureInfo.InvariantCulture);
      stopReason = "exit";
      break;
    }
  }

  static void Observe(Stopwatch clock) {
    accounting = complete = false;
    active = assigned = returned = 0;
    ids = "";
    queryError = 0;
    if (!signaled) {
      uint state = WaitForSingleObject(pi.hProcess, 0);
      if (state == 0) { signaled = true; Close(ref pi.hProcess); }
      else if (state != 258) { error = Marshal.GetLastWin32Error(); return; }
    }
    IntPtr buf = Marshal.AllocHGlobal(48);
    try {
      uint length;
      if (QueryInformationJobObject(job, JobObjectBasicAccountingInformation, buf, 48, out length)) {
        if (length == 48) {
          active = (uint)Marshal.ReadInt32(buf, 40);
          accounting = true;
        } else queryError = 13;
      } else queryError = Marshal.GetLastWin32Error();
    } finally { Marshal.FreeHGlobal(buf); }
    for (int capacity = 64; capacity <= 65536; capacity *= 2) {
      int bytes = checked(8 + capacity * IntPtr.Size);
      buf = Marshal.AllocHGlobal(bytes);
      try {
        uint length;
        if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, (uint)bytes, out length)) {
          int e = Marshal.GetLastWin32Error();
          if (e != 234) { queryError = e; return; }
        } else if (length >= 8 && length <= bytes) {
          assigned = (uint)Marshal.ReadInt32(buf, 0);
          returned = (uint)Marshal.ReadInt32(buf, 4);
          if (assigned == returned && returned <= capacity && length >= 8 + returned * IntPtr.Size) {
            StringBuilder list = new StringBuilder();
            for (int i = 0; i < returned && i < 2048; i++) {
              if (i > 0) list.Append(',');
              list.Append((uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64());
            }
            ids = list.ToString();
            complete = true;
            return;
          }
        }
      } finally { Marshal.FreeHGlobal(buf); }
      if (clock.ElapsedMilliseconds >= Budget) break;
    }
    queryError = 234;
  }
  static void Cleanup() {
    Stopwatch clock = Stopwatch.StartNew();
    terminated = TerminateJobObject(job, 1);
    if (!terminated) error = Marshal.GetLastWin32Error();
    if (!member && !TerminateProcess(pi.hProcess, 1)) error = Marshal.GetLastWin32Error();
    Close(ref pi.hThread);
    for (;;) {
      Observe(clock);
      elapsed = clock.ElapsedMilliseconds;
      if (elapsed > Budget) { reason = "deadline-unconfirmed"; ids = ""; complete = false; break; }
      if (signaled && accounting && complete && active == 0 && assigned == 0) {
        reason = "confirmed-empty";
        break;
      }
      if (elapsed == Budget) {
        reason = ((!signaled && error == 0) || (accounting && active > 0) || (complete && assigned > 0)) ? "still-active" : "query-failed";
        break;
      }
      Thread.Sleep((int)Math.Min(25, Budget - elapsed));
    }
    if (error == 0) error = queryError;
    if (!terminated || spawnError != 0 || error != 0 && reason == "confirmed-empty") reason = "operation-failed";
  }
  static string Flag(bool b) { return b ? "true" : "false"; }
  static bool Publish(IntPtr status, string token) {
    string json = "{\"v\":1,\"token\":\"" + token + "\",\"wrapperPid\":" + GetCurrentProcessId()
      + ",\"wrapperCreatedFt\":\"" + wrapperFt + "\",\"childPid\":" + pi.dwProcessId
      + ",\"childCreatedFt\":\"" + childFt + "\",\"phase\":\"" + (created ? "assigned" : "no-child")
      + "\",\"stopReason\":\"" + stopReason + "\",\"payloadExit\":" + payload
      + ",\"spawnError\":" + spawnError + ",\"rootSignaled\":" + Flag(signaled)
      + ",\"terminateOk\":" + Flag(terminated) + ",\"accountingOk\":" + Flag(accounting)
      + ",\"active\":" + active + ",\"listComplete\":" + Flag(complete)
      + ",\"assignedCount\":" + assigned + ",\"returnedCount\":" + returned
      + ",\"memberIds\":[" + ids + "],\"truncated\":" + Flag(returned > 2048)
      + ",\"reason\":\"" + reason + "\",\"win32Error\":" + error + ",\"elapsedMs\":" + elapsed + "}";
    byte[] bytes = Encoding.UTF8.GetBytes(json);
    uint n;
    return bytes.Length <= 65536 && WriteFile(status, bytes, (uint)bytes.Length, out n, Z) && n == bytes.Length;
  }
  public static int Main(string[] args) {
    Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
    if (args.Length < 3) return 126;
    IntPtr status = CreateFileW(ToLongPath(args[0]), GENERIC_WRITE, 0, Z, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, Z);
    if (status == new IntPtr(-1)) return 126;
    try {
      wrapperFt = Creation(GetCurrentProcess());
      Stream control = Console.OpenStandardInput();
      byte[] frame = ReadExact(control, 38);
      uint length = BitConverter.ToUInt32(frame, 34);
      if (frame[0] != 1 || frame[33] > 1 || length > 64 * 1024 * 1024 || (frame[33] == 0 && length != 0)) return 126;
      string token = BitConverter.ToString(frame, 1, 32).Replace("-", "").ToLowerInvariant();
      byte[] data = frame[33] == 0 ? null : ReadExact(control, (int)length);
      Background(delegate {
        try { control.ReadByte(); } catch {} finally { stop.Set(); }
      });
      try { Launch(args, data); }
      catch (Exception ex) {
        Win32Exception win = ex as Win32Exception;
        spawnError = win == null || win.NativeErrorCode == 0 ? 13 : win.NativeErrorCode;
        stopReason = "refused";
      } finally {
        Close(ref input);
        if (created) Cleanup();
      }
      if (created && data != null && (inputError != 0 || (stopReason == "exit" && (!inputDone.WaitOne(250) || inputError != 0)))) {
        error = inputError == 0 ? 1460 : inputError;
        reason = "operation-failed";
      }
      if (!Publish(status, token)) return 126;
      if (!CloseHandle(status)) return 126;
      status = Z;
      return reason == "confirmed-empty" || reason == "not-started" ? 0 : 125;
    } catch { return 126; }
    finally {
      Close(ref pi.hThread);
      Close(ref pi.hProcess);
      Close(ref job);
      Close(ref status);
    }
  }
}`;

type JobArtifact = { dir: string; exePath: string; sha256: string };

function verifyWin32JobRunnerCache(entry: JobArtifact): boolean {
  try {
    const st = lstatSync(entry.exePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return false;
    const digest = createHash("sha256").update(readFileSync(entry.exePath)).digest("hex");
    return digest === entry.sha256;
  } catch {
    return false;
  }
}

const cscCompiler = {
  findCompiler() {
    const winDir = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    const cscCandidates = [
      join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ];
    return cscCandidates.find((p) => existsSync(p));
  },
  compile(cscExe: string, csPath: string, exePath: string) {
    return spawnSync(cscExe, ["/nologo", "/optimize+", `/out:${exePath}`, csPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });
  },
};

class Win32JobRunner {
  private entry: JobArtifact | null = null;
  private exitRegistered = false;
  private readonly compiler: typeof cscCompiler;

  constructor(compiler = cscCompiler) {
    this.compiler = compiler;
  }

  dispose(): void {
    const current = this.entry;
    this.entry = null;
    if (current) {
      try { rmSync(current.dir, { recursive: true, force: true }); } catch {}
    }
  }

  ensure(): { dir: string; exePath: string } {
    if (this.entry !== null) {
      if (verifyWin32JobRunnerCache(this.entry)) {
        return { dir: this.entry.dir, exePath: this.entry.exePath };
      }
      this.dispose();
    }
    const cscExe = this.compiler.findCompiler();
    if (!cscExe) {
      throw new Error("csc.exe not found for Win32 Job Object runner");
    }
    const dir = mkdtempSync(join(tmpdir(), "ds-win-job-"));
    const csPath = join(dir, `runner-${randomBytes(8).toString("hex")}.cs`);
    const exePath = join(dir, `runner-${randomBytes(12).toString("hex")}.exe`);
    let compiled = false;
    try {
      writeFileSync(csPath, WIN32_JOB_RUNNER_CS, "utf8");
      const res = this.compiler.compile(cscExe, csPath, exePath);
      if (res.status !== 0 || !existsSync(exePath)) {
        throw new Error(`csc.exe failed (${res.status}): ${(res.stderr || res.stdout || "").trim()}`);
      }
      const st = lstatSync(exePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
        throw new Error("compiled Win32 Job Object runner failed integrity check");
      }
      const sha256 = createHash("sha256").update(readFileSync(exePath)).digest("hex");
      this.entry = { dir, exePath, sha256 };
      if (!this.exitRegistered) {
        this.exitRegistered = true;
        process.once("exit", () => this.dispose());
      }
      compiled = true;
      return { dir, exePath };
    } finally {
      try { unlinkSync(csPath); } catch {}
      if (!compiled) {
        try { rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

const jobRunner = new Win32JobRunner();

export function ensureWin32JobRunnerExe(): { dir: string; exePath: string } {
  return jobRunner.ensure();
}

export function creationTime(ft: unknown): { us: bigint; ms: number } | null {
  if (typeof ft !== "string" || !/^[1-9]\d{0,18}$/.test(ft)) return null;
  const ticks = BigInt(ft) - 116444736000000000n;
  if (ticks <= 0n || ticks > 2534023007999999999n) return null;
  return { us: ticks / 10n, ms: Number(ticks / 10000n) };
}

type Sample = {
  rootSignaled: boolean; accountingOk: boolean; active: number; listComplete: boolean;
  assignedCount: number; returnedCount: number; elapsedMs: number;
};

export function classifyObservation(s: Sample): string {
  if (s.elapsedMs > 5000 || s.elapsedMs < 0) return "deadline-unconfirmed";
  const complete = s.listComplete && s.assignedCount === s.returnedCount;
  if (!s.rootSignaled || (s.accountingOk && s.active > 0) || (complete && s.assignedCount > 0)) return "still-active";
  if (!s.accountingOk || !complete) return "query-failed";
  return "confirmed-empty";
}

type Receipt = Sample & {
  v: number; token: string; wrapperPid: number; wrapperCreatedFt: string;
  childPid: number; childCreatedFt: string; phase: string; stopReason: string;
  payloadExit: number | null; spawnError: number; terminateOk: boolean;
  memberIds: number[]; truncated: boolean; reason: string; win32Error: number;
};

export type JobResult = {
  ok: boolean; survivors: number[]; code: number | null; reason: string;
  wrapperCreatedFt?: string; childCreatedFt?: string; childPid?: number;
};

const uint = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

function unconfirmed(pid: number, reason: string): JobResult {
  return { ok: false, survivors: [pid], code: null, reason };
}

export function verifyReceipt(bytes: Buffer, token: string, pid: number, exit: number | null, verifiedLive = false, floorMs = 0): JobResult {
  const bad = unconfirmed(pid, "invalid-receipt");
  if (!bytes.length || bytes.length > 65536) return bad;
  let r: Receipt;
  try { r = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)); } catch { return bad; }
  if (!r || r.v !== 1 || !/^[0-9a-f]{64}$/.test(token) || r.token !== token || r.wrapperPid !== pid || !uint(pid) || pid <= 1
    || (creationTime(r.wrapperCreatedFt)?.ms ?? -Infinity) < floorMs - 32 || ![r.spawnError, r.childPid, r.win32Error, r.elapsedMs, r.active, r.assignedCount, r.returnedCount].every(uint)
    || ![r.terminateOk, r.rootSignaled, r.accountingOk, r.listComplete, r.truncated].every(b => typeof b === "boolean")
    || !Array.isArray(r.memberIds) || r.memberIds.some(id => !uint(id) || id <= 1 || id === pid)
    || new Set(r.memberIds).size !== r.memberIds.length || r.truncated !== (r.returnedCount > 2048)
    || (r.listComplete ? r.assignedCount !== r.returnedCount || r.memberIds.length !== Math.min(r.returnedCount, 2048) : r.memberIds.length !== 0)
    || !["exit", "cancel", "refused"].includes(r.stopReason)
    || (r.stopReason === "exit" ? !uint(r.payloadExit) : r.payloadExit !== null)
    || (r.stopReason === "refused") !== (r.spawnError !== 0)) return bad;
  if (verifiedLive || exit === null) return unconfirmed(pid, "wrapper-unconfirmed");
  const identity = { wrapperCreatedFt: r.wrapperCreatedFt, childCreatedFt: r.childCreatedFt, childPid: r.childPid };
  if (r.phase === "no-child") {
    if (exit !== 0 || r.reason !== "not-started" || r.childPid || r.childCreatedFt !== "0" || r.stopReason === "exit"
      || r.rootSignaled || r.terminateOk || r.accountingOk || r.listComplete || r.active || r.assignedCount || r.returnedCount || r.elapsedMs || r.win32Error) return bad;
    return { ...identity, ok: true, code: 127, survivors: [], reason: r.reason + " (" + r.spawnError + ")" };
  }
  if (r.phase !== "assigned" || r.childPid <= 1 || r.childPid === pid || !creationTime(r.childCreatedFt)
    || BigInt(r.childCreatedFt) < BigInt(r.wrapperCreatedFt)) return bad;
  const observation = classifyObservation(r);
  if (r.reason !== observation && r.reason !== "operation-failed") return bad;
  if (r.reason === "confirmed-empty" && (r.spawnError || r.win32Error || !r.terminateOk)) return bad;
  const ok = exit === 0 && r.reason === "confirmed-empty";
  const live = observation === "still-active" && r.listComplete && !r.truncated ? r.memberIds : [];
  const reason = ok ? r.reason : (r.reason === "confirmed-empty" ? "wrapper-unconfirmed" : r.reason)
    + " (" + (r.win32Error || r.spawnError) + ", " + r.elapsedMs + " ms)";
  return { ...identity, ok, survivors: ok ? [] : live.length ? live : [pid], code: r.payloadExit, reason };
}

export type Win32Job = {
  child: ChildProcess; spawnEpochMs: number; completion: Promise<JobResult>; stop: () => Promise<JobResult>;
};

type LaunchOptions = {
  cwd: string; env: NodeJS.ProcessEnv; input?: string; stdout?: number; stderr?: number;
  cancel?: AbortSignal; deadlineMs?: number;
};

function executable(name: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (!name) throw new Error("Empty executable");
  const path = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? process.env.PATH ?? "";
  const dirs = /[\\/:]/.test(name) ? [cwd] : [cwd, ...path.split(";")];
  for (const dir of dirs) {
    const base = resolve(cwd, dir.replace(/^"|"$/g, ""), name);
    for (const file of win32.extname(name) ? [base] : [base + ".com", base + ".exe"]) {
      if (existsSync(file)) return file;
    }
  }
  throw new Error("Executable not found");
}

function readReceipt(path: string): Buffer {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536n || stat.nlink !== 1n) throw new Error();
  const fd = openSync(path, "r");
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || !opened.isFile()) throw new Error();
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== Number(stat.size)) throw new Error();
    return bytes.subarray(0, used);
  } finally { closeSync(fd); }
}

export function launchWin32Job(command: string[], at: LaunchOptions): Win32Job | null {
  const exe = executable(command[0] ?? "", at.cwd, at.env);
  const runner = ensureWin32JobRunnerExe();
  const path = join(runner.dir, randomBytes(16).toString("hex") + ".json");
  const token = randomBytes(32);
  const length = Buffer.byteLength(at.input ?? "");
  if (length > 64 * 1024 * 1024) throw new Error("Job input too large");
  const frame = Buffer.alloc(38 + length);
  frame[0] = 1;
  token.copy(frame, 1);
  frame[33] = Number(at.input !== undefined);
  frame.writeUInt32LE(length, 34);
  if (at.input) frame.write(at.input, 38);
  if (at.cancel?.aborted || performance.now() >= (at.deadlineMs ?? Infinity)) return null;
  const spawnEpochMs = Date.now();
  const child = spawn(runner.exePath, [path, exe, ...command], {
    cwd: at.cwd, env: at.env, windowsHide: true, stdio: ["pipe", at.stdout ?? "pipe", at.stderr ?? "pipe"],
  });
  let finished = false;
  let stopping = false;
  let emergency = false;
  let timer: NodeJS.Timeout | undefined;
  let finish!: (result: JobResult) => void;
  const completion = new Promise<JobResult>(resolveJob => {
    finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      resolveJob(result);
    };
  });
  const stop = (): Promise<JobResult> => {
    if (!stopping && !finished) {
      stopping = true;
      timer = setTimeout(() => {
        emergency = true;
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch {}
        }
        timer = setTimeout(() => {
          child.unref();
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (child.pid !== undefined) finish(unconfirmed(child.pid, "wrapper-unconfirmed"));
        }, 500);
      }, 6500);
      try { child.stdin?.end(Buffer.of(1)); } catch { child.stdin?.destroy(); }
    }
    return completion;
  };
  child.on("error", () => {
    if (child.pid === undefined) finish({ ok: true, code: 127, survivors: [], reason: "not-started" });
    else void stop();
  });
  child.once("exit", code => {
    const pid = child.pid!;
    try {
      const receipt = verifyReceipt(readReceipt(path), token.toString("hex"), pid, code, false, spawnEpochMs);
      if (receipt.wrapperCreatedFt) try { unlinkSync(path); } catch {}
      finish(emergency ? unconfirmed(pid, "wrapper-unconfirmed") : receipt);
    } catch { finish(unconfirmed(pid, "missing-receipt")); }
  });
  child.stdin?.on("error", () => { void stop(); });
  try { child.stdin?.write(frame); } catch { child.stdin?.destroy(); void stop(); }
  return { child, spawnEpochMs, completion, stop };
}
