// Isolated Win32 hidden desktop launcher for ZTerm E2E runs.
// Creates a dedicated kernel desktop under WinSta0, starts the owned executable
// directly on that desktop inside a kill-on-close Job Object, and tears down
// both the Job Object and desktop handle deterministically on stop, parent exit,
// or child exit. Never changes the user's active interactive desktop.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class E2eHiddenDesktopLauncher {
    const string DESKTOP_PREFIX = "ZTermE2E_";
    const uint DESKTOP_ALL = 0x000F01FF;
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectBasicProcessIdList = 3;
    const uint ES_CONTINUOUS = 0x80000000;
    const uint ES_SYSTEM_REQUIRED = 0x00000001;
    const uint WAIT_OBJECT_0 = 0x00000000;
    const uint WAIT_FAILED = 0xFFFFFFFF;
    const uint INFINITE = 0xFFFFFFFF;
    const uint STILL_ACTIVE = 259;

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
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
    struct IO_COUNTERS {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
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
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("user32.dll", EntryPoint = "CreateDesktopW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateDesktopW(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode,
        uint dwFlags, uint dwDesiredAccess, IntPtr lpsa);

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int informationClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION information, int informationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
        IntPtr information, int informationLength, out int returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);

    [DllImport("kernel32.dll", EntryPoint = "CreateEventW", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateEventW(IntPtr eventAttributes, bool manualReset, bool initialState, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetEvent(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    static extern ulong GetTickCount64();

    [DllImport("kernel32.dll")]
    static extern uint SetThreadExecutionState(uint flags);

    static string Quote(string value) {
        if (value == null) return "null";
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (char c in value) {
            if (c == '\\') sb.Append("\\\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 0x20 || c > 0x7e) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        sb.Append('"');
        return sb.ToString();
    }

    static string QuoteArgument(string value) {
        if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
        var result = new StringBuilder();
        result.Append('"');
        int backslashes = 0;
        foreach (char c in value) {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('"');
                backslashes = 0;
                continue;
            }
            result.Append('\\', backslashes);
            backslashes = 0;
            result.Append(c);
        }
        result.Append('\\', backslashes * 2);
        result.Append('"');
        return result.ToString();
    }

    static bool IsValidHiddenDesktopName(string name) {
        if (string.IsNullOrEmpty(name)) return false;
        if (string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Winlogon", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Disconnect", StringComparison.OrdinalIgnoreCase)) {
            return false;
        }
        if (!name.StartsWith(DESKTOP_PREFIX, StringComparison.Ordinal)) return false;
        int suffixLen = name.Length - DESKTOP_PREFIX.Length;
        if (suffixLen < 12 || suffixLen > 48) return false;
        for (int i = DESKTOP_PREFIX.Length; i < name.Length; i++) {
            char c = name[i];
            bool ok = (c >= 'a' && c <= 'z')
                || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9')
                || c == '_'
                || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    static void WaitForJobEmptyBestEffort(IntPtr job, DateTime deadline) {
        int size = 8 + IntPtr.Size * 1024;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            while (DateTime.UtcNow < deadline) {
                int returned;
                if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, size, out returned)) {
                    return;
                }
                int assigned = Marshal.ReadInt32(buffer, 0);
                if (assigned == 0) return;
                Thread.Sleep(10);
            }
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }

    static bool TryCloseDesktop(ref IntPtr hDesk) {
        if (hDesk == IntPtr.Zero) return true;
        for (int i = 0; i < 40; i++) {
            if (CloseDesktop(hDesk)) {
                hDesk = IntPtr.Zero;
                return true;
            }
            Thread.Sleep(50);
        }
        return false;
    }

    static int Run(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        Process parent = null;
        IntPtr hDesk = IntPtr.Zero;
        IntPtr hJob = IntPtr.Zero;
        IntPtr stopEvent = IntPtr.Zero;
        object stopEventLock = new object();
        PROCESS_INFORMATION child = new PROCESS_INFORMATION();
        bool childAssigned = false;
        bool executionStateSet = false;
        bool startedEmitted = false;
        int? childExitCode = null;
        bool deskCloseAttempted = false;
        bool deskClosed = false;

        try {
            if (args.Length != 4) {
                throw new Exception("usage: <desktopName> <exePath> <cwd> <parentPid>");
            }
            string desktopName = args[0];
            string exePath = args[1];
            string cwd = args[2];
            int parentPid;
            if (!IsValidHiddenDesktopName(desktopName)) {
                throw new Exception("invalid hidden desktop name");
            }
            if (string.IsNullOrWhiteSpace(exePath) || !File.Exists(exePath)) {
                throw new Exception("target executable does not exist");
            }
            if (string.IsNullOrWhiteSpace(cwd) || !Directory.Exists(cwd)) {
                throw new Exception("working directory does not exist");
            }
            if (!int.TryParse(args[3], out parentPid) || parentPid <= 0) {
                throw new Exception("invalid parent PID");
            }

            parent = Process.GetProcessById(parentPid);
            IntPtr parentHandle = parent.Handle;
            if (WaitForSingleObject(parentHandle, 0) == WAIT_OBJECT_0) {
                throw new Exception("parent process already exited before hidden desktop launch");
            }

            hDesk = CreateDesktopW(desktopName, IntPtr.Zero, IntPtr.Zero, 0, DESKTOP_ALL, IntPtr.Zero);
            if (hDesk == IntPtr.Zero) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref limits,
                Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)))) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            stopEvent = CreateEventW(IntPtr.Zero, true, false, null);
            if (stopEvent == IntPtr.Zero) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
            executionStateSet = true;

            var startup = new STARTUPINFO();
            startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            startup.lpDesktop = "WinSta0\\" + desktopName;
            string quotedExe = QuoteArgument(exePath);
            var commandLine = new StringBuilder(quotedExe, quotedExe.Length + 1024);

            if (!CreateProcessW(exePath, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                IntPtr.Zero, cwd, ref startup, out child)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            if (!AssignProcessToJobObject(hJob, child.hProcess)) {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(child.hProcess, 1);
                throw new Win32Exception(err);
            }
            childAssigned = true;

            if (ResumeThread(child.hThread) == uint.MaxValue) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            CloseHandle(child.hThread);
            child.hThread = IntPtr.Zero;

            ulong startedAt = GetTickCount64();
            Console.WriteLine("{\"ok\":true,\"pid\":" + child.dwProcessId
                + ",\"desktopName\":" + Quote(desktopName)
                + ",\"clockDomain\":\"windows-boot-ms\",\"startedAt\":" + startedAt + "}");
            Console.Out.Flush();
            startedEmitted = true;

            // Watch stdin for an explicit "stop" command or EOF on a background thread.
            var stdinWatcher = new Thread(() => {
                try {
                    string line;
                    while ((line = Console.In.ReadLine()) != null) {
                        if (string.Equals(line.Trim(), "stop", StringComparison.Ordinal)) {
                            break;
                        }
                    }
                } catch {
                    // Treat stdin errors as a stop trigger.
                } finally {
                    lock (stopEventLock) {
                        if (stopEvent != IntPtr.Zero) {
                            SetEvent(stopEvent);
                        }
                    }
                }
            });
            stdinWatcher.IsBackground = true;
            stdinWatcher.Start();

            // Block on all three stop triggers simultaneously: stdin stop/EOF,
            // parent process exit, or owned child process exit.
            var waitHandles = new IntPtr[] { stopEvent, parentHandle, child.hProcess };
            uint waitResult = WaitForMultipleObjects((uint)waitHandles.Length, waitHandles, false, INFINITE);
            if (waitResult == WAIT_FAILED) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            if (waitResult == WAIT_OBJECT_0 + 2 || WaitForSingleObject(child.hProcess, 0) == WAIT_OBJECT_0) {
                uint code;
                if (GetExitCodeProcess(child.hProcess, out code) && code != STILL_ACTIVE) {
                    childExitCode = unchecked((int)code);
                }
            }

            // Tear down the entire job (zterm.exe, WebView2 children, ConPTY helpers)
            // atomically before closing handles and releasing the desktop object.
            TerminateJobObject(hJob, 0);
            var teardownDeadline = DateTime.UtcNow.AddMilliseconds(5000);
            WaitForSingleObject(child.hProcess, 5000);
            if (!childExitCode.HasValue && WaitForSingleObject(child.hProcess, 0) == WAIT_OBJECT_0) {
                uint code;
                if (GetExitCodeProcess(child.hProcess, out code) && code != STILL_ACTIVE) {
                    childExitCode = unchecked((int)code);
                }
            }
            WaitForJobEmptyBestEffort(hJob, teardownDeadline);

            CloseHandle(child.hProcess);
            child.hProcess = IntPtr.Zero;
            CloseHandle(hJob);
            hJob = IntPtr.Zero;
            childAssigned = false;

            deskCloseAttempted = true;
            deskClosed = TryCloseDesktop(ref hDesk);
            SetThreadExecutionState(ES_CONTINUOUS);
            executionStateSet = false;

            string exitCodeJson = childExitCode.HasValue ? childExitCode.Value.ToString() : "null";
            Console.WriteLine("{\"closed\":true,\"deskClosed\":" + (deskClosed ? "true" : "false")
                + ",\"childExitCode\":" + exitCodeJson + "}");
            Console.Out.Flush();
            return 0;
        } catch (Exception error) {
            if (!startedEmitted) {
                Console.WriteLine("{\"ok\":false,\"error\":" + Quote(error.Message) + "}");
                Console.Out.Flush();
                return 3;
            }
            Console.Error.WriteLine("[e2e hidden-desktop] " + error.Message);
            return 3;
        } finally {
            if (childAssigned && hJob != IntPtr.Zero) {
                TerminateJobObject(hJob, 0);
            }
            if (!childAssigned && child.hProcess != IntPtr.Zero) {
                TerminateProcess(child.hProcess, 1);
            }
            if (child.hThread != IntPtr.Zero) {
                CloseHandle(child.hThread);
                child.hThread = IntPtr.Zero;
            }
            if (child.hProcess != IntPtr.Zero) {
                WaitForSingleObject(child.hProcess, 2000);
                CloseHandle(child.hProcess);
                child.hProcess = IntPtr.Zero;
            }
            if (hJob != IntPtr.Zero) {
                CloseHandle(hJob);
                hJob = IntPtr.Zero;
            }
            if (!deskCloseAttempted && hDesk != IntPtr.Zero) {
                TryCloseDesktop(ref hDesk);
            }
            if (executionStateSet) {
                SetThreadExecutionState(ES_CONTINUOUS);
            }
            lock (stopEventLock) {
                if (stopEvent != IntPtr.Zero) {
                    CloseHandle(stopEvent);
                    stopEvent = IntPtr.Zero;
                }
            }
            if (parent != null) {
                parent.Dispose();
            }
        }
    }

    static int Main(string[] args) {
        return Run(args);
    }
}
