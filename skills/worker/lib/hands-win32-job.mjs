import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const WIN32_JOB_RUNNER_CS = [
    "using System;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class DsWinJobRunner {",
    "  private const uint CREATE_SUSPENDED = 0x00000004;",
    "  private const uint CREATE_NO_WINDOW = 0x08000000;",
    "  private const uint STARTF_USESTDHANDLES = 0x00000100;",
    "  private const int STD_OUTPUT_HANDLE = -11;",
    "  private const int STD_ERROR_HANDLE = -12;",
    "  private const uint INFINITE = 0xFFFFFFFF;",
    "  private const uint WAIT_OBJECT_0 = 0x00000000;",
    "  private const int JobObjectBasicProcessIdList = 3;",
    "  private const int JobObjectExtendedLimitInformation = 9;",
    "  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;",
    "  private const uint GENERIC_READ = 0x80000000;",
    "  private const uint FILE_SHARE_READ = 1;",
    "  private const uint FILE_SHARE_WRITE = 2;",
    "  private const uint OPEN_EXISTING = 3;",
    "  private const uint GENERIC_WRITE = 0x40000000;",
    "  private const uint CREATE_ALWAYS = 2;",
    "  private const uint FILE_ATTRIBUTE_NORMAL = 0x80;",
    "  [StructLayout(LayoutKind.Sequential)] private struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct IO_COUNTERS { public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount; public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public uint dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public uint dwProcessId; public uint dwThreadId; }",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern IntPtr GetStdHandle(int nStdHandle);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern uint ResumeThread(IntPtr hThread);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool CloseHandle(IntPtr hObject);",
    "  private static string QuoteArg(string a) {",
    "    StringBuilder sb = new StringBuilder();",
    "    sb.Append('\"');",
    "    int bs = 0;",
    "    for (int i = 0; i < a.Length; i++) {",
    "      char c = a[i];",
    "      if (c == '\\\\') { bs++; }",
    "      else if (c == '\"') { sb.Append('\\\\', bs * 2 + 1); sb.Append('\"'); bs = 0; }",
    "      else { if (bs > 0) { sb.Append('\\\\', bs); bs = 0; } sb.Append(c); }",
    "    }",
    "    if (bs > 0) sb.Append('\\\\', bs * 2);",
    "    sb.Append('\"');",
    "    return sb.ToString();",
    "  }",
    "  private static uint[] QueryJobPids(IntPtr hJob, out bool ok) {",
    "    ok = false; int bufSize = 4096;",
    "    for (int attempt = 0; attempt < 4; attempt++) {",
    "      IntPtr buf = Marshal.AllocHGlobal(bufSize);",
    "      try {",
    "        uint retLen;",
    "        if (QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen)) {",
    "          ok = true; int inList = Marshal.ReadInt32(buf, 4); uint[] pids = new uint[inList];",
    "          for (int i = 0; i < inList; i++) { pids[i] = (uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64(); }",
    "          return pids;",
    "        }",
    "        if (Marshal.GetLastWin32Error() == 234) { int total = Marshal.ReadInt32(buf, 0); if (total > 0) { bufSize = 8 + (total + 16) * IntPtr.Size; continue; } }",
    "        return new uint[0];",
    "      } finally { Marshal.FreeHGlobal(buf); }",
    "    }",
    "    return new uint[0];",
    "  }",
    "  private static string ToLongPath(string p) {",
    "    if (p.Length < 240 || p.StartsWith(\"\\\\\\\\?\\\\\")) return p;",
    "    if (p.StartsWith(\"\\\\\\\\\")) return \"\\\\\\\\?\\\\UNC\\\\\" + p.Substring(2);",
    "    if (p.Length >= 3 && p[1] == ':' && p[2] == '\\\\') return \"\\\\\\\\?\\\\\" + p;",
    "    return p;",
    "  }",
    "  private static void WriteStatus(string path, int exitCode, bool sweepOk, uint[] survivors, int spawnError) {",
    "    StringBuilder sb = new StringBuilder();",
    "    sb.Append(\"{\\\"exitCode\\\":\").Append(exitCode).Append(\",\\\"sweepOk\\\":\").Append(sweepOk ? \"true\" : \"false\").Append(\",\\\"survivors\\\":[\");",
    "    for (int i = 0; i < survivors.Length; i++) { if (i > 0) sb.Append(','); sb.Append(survivors[i]); }",
    "    sb.Append(\"],\\\"spawnError\\\":\").Append(spawnError).Append('}');",
    "    byte[] data = new UTF8Encoding(false).GetBytes(sb.ToString());",
    "    IntPtr h = CreateFileW(ToLongPath(path), GENERIC_WRITE, FILE_SHARE_READ, IntPtr.Zero, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);",
    "    if (h != IntPtr.Zero && h != new IntPtr(-1)) {",
    "      try { uint written; WriteFile(h, data, (uint)data.Length, out written, IntPtr.Zero); } finally { CloseHandle(h); }",
    "    }",
    "  }",
    "  public static int Main(string[] args) {",
    "    if (args.Length < 2) return 127;",
    "    string statusPath = args[0];",
    "    string exe = args[1];",
    "    StringBuilder cmd = new StringBuilder(QuoteArg(exe));",
    "    for (int i = 2; i < args.Length; i++) { cmd.Append(' ').Append(QuoteArg(args[i])); }",
    "    bool sweepOk = false; uint[] survivors = new uint[0]; int spawnError = 0; int rc = 127;",
    "    IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);",
    "    if (hJob == IntPtr.Zero) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "    IntPtr hNul = IntPtr.Zero;",
    "    try {",
    "      JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;",
    "      int infoSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "      IntPtr infoPtr = Marshal.AllocHGlobal(infoSize);",
    "      try { Marshal.StructureToPtr(info, infoPtr, false); if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, infoPtr, (uint)infoSize)) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; } } finally { Marshal.FreeHGlobal(infoPtr); }",
    "      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES(); sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)); sa.bInheritHandle = true;",
    "      hNul = CreateFileW(\"NUL\", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);",
    "      STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.dwFlags = STARTF_USESTDHANDLES; si.hStdInput = hNul; si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE); si.hStdError = GetStdHandle(STD_ERROR_HANDLE);",
    "      PROCESS_INFORMATION pi;",
    "      if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory, ref si, out pi)) { spawnError = Marshal.GetLastWin32Error(); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "      try {",
    "        if (!AssignProcessToJobObject(hJob, pi.hProcess)) { spawnError = Marshal.GetLastWin32Error(); TerminateProcess(pi.hProcess, 1); TerminateJobObject(hJob, 1); WriteStatus(statusPath, 127, true, survivors, spawnError); return 127; }",
    "        ResumeThread(pi.hThread);",
    "        uint wr = WaitForSingleObject(pi.hProcess, INFINITE);",
    "        uint exitCode = 1; if (wr == WAIT_OBJECT_0) GetExitCodeProcess(pi.hProcess, out exitCode);",
    "        rc = (int)exitCode;",
    "        TerminateJobObject(hJob, 1);",
    "        for (int i = 0; i < 20; i++) { bool qOk; survivors = QueryJobPids(hJob, out qOk); if (qOk && survivors.Length == 0) { sweepOk = true; break; } System.Threading.Thread.Sleep(25); }",
    "        WriteStatus(statusPath, rc, sweepOk, survivors, 0);",
    "        return rc;",
    "      } finally { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }",
    "    } finally { if (hNul != IntPtr.Zero && hNul != new IntPtr(-1)) CloseHandle(hNul); CloseHandle(hJob); }",
    "  }",
    "}",
].join("\n");
function verifyWin32JobRunnerCache(entry) {
    try {
        const st = lstatSync(entry.exePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0)
            return false;
        const digest = createHash("sha256").update(readFileSync(entry.exePath)).digest("hex");
        return digest === entry.sha256;
    }
    catch {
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
    compile(cscExe, csPath, exePath) {
        return spawnSync(cscExe, ["/nologo", "/optimize+", `/out:${exePath}`, csPath], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 20_000,
        });
    },
};
class Win32JobRunner {
    entry = null;
    exitRegistered = false;
    compiler;
    constructor(compiler = cscCompiler) {
        this.compiler = compiler;
    }
    dispose() {
        const current = this.entry;
        this.entry = null;
        if (current) {
            try {
                rmSync(current.dir, { recursive: true, force: true });
            }
            catch { }
        }
    }
    ensure() {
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
        }
        finally {
            try {
                unlinkSync(csPath);
            }
            catch { }
            if (!compiled) {
                try {
                    rmSync(dir, { recursive: true, force: true });
                }
                catch { }
            }
        }
    }
}
const jobRunner = new Win32JobRunner();
export function ensureWin32JobRunnerExe() {
    return jobRunner.ensure();
}
