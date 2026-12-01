using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class WindowTracker {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("dwmapi.dll")]
    public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    public const byte VK_VOLUME_MUTE = 0xAD;
    public const byte VK_VOLUME_DOWN = 0xAE;
    public const byte VK_VOLUME_UP = 0xAF;
    public const uint KEYEVENTF_KEYUP = 0x0002;

    public const uint WM_APPCOMMAND = 0x0319;
    public const int APPCOMMAND_MEDIA_NEXTTRACK = 11;
    public const int APPCOMMAND_MEDIA_PREVIOUSTRACK = 12;
    public const int APPCOMMAND_MEDIA_PLAY = 46;
    public const int APPCOMMAND_MEDIA_PAUSE = 47;

    public static void SendVolumeKey(byte vk) {
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    private static string EscapeJson(string input) {
        if (string.IsNullOrEmpty(input)) return "";
        return input
            .Replace("\\", "\\\\")
            .Replace("\"", "\\\"")
            .Replace("\r", "")
            .Replace("\n", "");
    }

    private static IntPtr FindSpotifyWindow(out string title, out bool running) {
        title = "";
        running = false;
        Process[] procs = Process.GetProcessesByName("Spotify");
        if (procs == null || procs.Length == 0) {
            return IntPtr.Zero;
        }
        running = true;
        foreach (Process proc in procs) {
            try {
                if (proc.MainWindowHandle != IntPtr.Zero) {
                    title = proc.MainWindowTitle ?? "";
                    return proc.MainWindowHandle;
                }
            } catch {
                // Ignore inaccessible process handles
            }
        }
        return IntPtr.Zero;
    }

    private static void HandleSpotifyCommand(string action, int appCommand) {
        string title;
        bool running;
        IntPtr hwnd = FindSpotifyWindow(out title, out running);
        if (!running) {
            Console.WriteLine(string.Format("{{\"action\":\"{0}\",\"running\":false,\"success\":false,\"error\":\"Spotify is not running\"}}", action));
            return;
        }
        if (hwnd == IntPtr.Zero) {
            Console.WriteLine(string.Format("{{\"action\":\"{0}\",\"running\":true,\"hasWindow\":false,\"success\":false,\"error\":\"Spotify window not found\"}}", action));
            return;
        }
        SendMessage(hwnd, WM_APPCOMMAND, hwnd, (IntPtr)(appCommand << 16));
        Console.WriteLine(string.Format("{{\"action\":\"{0}\",\"running\":true,\"hasWindow\":true,\"success\":true,\"title\":\"{1}\"}}", action, EscapeJson(title)));
    }

    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    public static void Main(string[] args) {
        if (args.Length > 0) {
            if (args[0] == "--volume-up") {
                SendVolumeKey(VK_VOLUME_UP);
                Console.WriteLine("{\"action\":\"volume-up\",\"success\":true}");
                return;
            }
            if (args[0] == "--volume-down") {
                SendVolumeKey(VK_VOLUME_DOWN);
                Console.WriteLine("{\"action\":\"volume-down\",\"success\":true}");
                return;
            }
            if (args[0] == "--volume-mute") {
                SendVolumeKey(VK_VOLUME_MUTE);
                Console.WriteLine("{\"action\":\"volume-mute\",\"success\":true}");
                return;
            }
            if (args[0] == "--spotify-status") {
                string title;
                bool running;
                IntPtr hwnd = FindSpotifyWindow(out title, out running);
                bool hasWindow = hwnd != IntPtr.Zero;
                bool isPlaying = hasWindow && !string.IsNullOrEmpty(title) &&
                    title != "Spotify" && title != "Spotify Free" && title != "Spotify Premium";
                Console.WriteLine(string.Format(
                    "{{\"running\":{0},\"hasWindow\":{1},\"isPlaying\":{2},\"title\":\"{3}\"}}",
                    running ? "true" : "false",
                    hasWindow ? "true" : "false",
                    isPlaying ? "true" : "false",
                    EscapeJson(title)
                ));
                return;
            }
            if (args[0] == "--spotify-pause") {
                HandleSpotifyCommand("spotify-pause", APPCOMMAND_MEDIA_PAUSE);
                return;
            }
            if (args[0] == "--spotify-resume") {
                HandleSpotifyCommand("spotify-resume", APPCOMMAND_MEDIA_PLAY);
                return;
            }
            if (args[0] == "--spotify-next") {
                HandleSpotifyCommand("spotify-next", APPCOMMAND_MEDIA_NEXTTRACK);
                return;
            }
            if (args[0] == "--spotify-prev") {
                HandleSpotifyCommand("spotify-prev", APPCOMMAND_MEDIA_PREVIOUSTRACK);
                return;
            }
        }

        uint ignorePid = 0;
        bool once = false;

        for (int i = 0; i < args.Length; i++) {
            if (args[i] == "--ignore-pid" && i + 1 < args.Length) {
                uint.TryParse(args[i + 1], out ignorePid);
            } else if (args[i] == "--once") {
                once = true;
            }
        }

        IntPtr lastHwnd = IntPtr.Zero;
        RECT lastRect = new RECT();

        while (true) {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd != IntPtr.Zero && IsWindowVisible(hwnd) && !IsIconic(hwnd)) {
                uint pid = 0;
                GetWindowThreadProcessId(hwnd, out pid);

                if (ignorePid == 0 || pid != ignorePid) {
                    RECT rect = new RECT();
                    int hr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
                    if (hr != 0 || (rect.Right == 0 && rect.Bottom == 0)) {
                        GetWindowRect(hwnd, out rect);
                    }

                    int width = rect.Right - rect.Left;
                    int height = rect.Bottom - rect.Top;

                    // Ensure minimum reasonable window dimensions
                    if (width > 120 && height > 120) {
                        StringBuilder className = new StringBuilder(256);
                        GetClassName(hwnd, className, 256);
                        string cls = className.ToString();

                        // Filter out Windows shell chrome and desktop backdrops
                        if (cls != "Progman" && cls != "WorkerW" && cls != "Shell_TrayWnd" && cls != "Shell_SecondaryTrayWnd") {
                            bool changed = (hwnd != lastHwnd) ||
                                           (Math.Abs(rect.Left - lastRect.Left) > 2) ||
                                           (Math.Abs(rect.Top - lastRect.Top) > 2) ||
                                           (Math.Abs(rect.Right - lastRect.Right) > 2) ||
                                           (Math.Abs(rect.Bottom - lastRect.Bottom) > 2);

                            if (changed) {
                                lastHwnd = hwnd;
                                lastRect = rect;

                                StringBuilder title = new StringBuilder(512);
                                GetWindowText(hwnd, title, 512);
                                string cleanTitle = title.ToString()
                                    .Replace("\\", "\\\\")
                                    .Replace("\"", "\\\"")
                                    .Replace("\r", "")
                                    .Replace("\n", "");

                                Console.WriteLine(string.Format(
                                    "{{\"hwnd\":{0},\"pid\":{1},\"title\":\"{2}\",\"className\":\"{3}\",\"left\":{4},\"top\":{5},\"width\":{6},\"height\":{7}}}",
                                    hwnd.ToInt64(), pid, cleanTitle, cls, rect.Left, rect.Top, width, height
                                ));
                                Console.Out.Flush();

                                if (once) {
                                    return;
                                }
                            }
                        }
                    }
                }
            }

            if (once) {
                Console.WriteLine("{}");
                return;
            }

            Thread.Sleep(200);
        }
    }
}
