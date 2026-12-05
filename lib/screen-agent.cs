// dsh-lan-share screen agent.
//
// Compiled on demand with the .NET Framework C# compiler that ships with
// Windows (csc.exe). It captures the whole desktop and injects mouse and
// keyboard input. Protocol:
//
//   stdout : repeated frames, 4-byte little-endian length + JPEG bytes
//   stdin  : one command per line
//            size <width> <quality> <fps>
//            move <x> <y>        (0..65535 of the virtual desktop)
//            down <button>       (0 left, 1 right, 2 middle)
//            up <button>
//            click <button>
//            wheel <delta>
//            key <vk> <down>     (down = 1 press, 0 release)
//            text <base64>       (UTF-8 text typed as Unicode keystrokes)
//            pause / resume
//            quit
//
// Everything that can fail is reported on stderr; stdout stays binary.

using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class ScreenAgent
{
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;

    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    private static int _targetWidth = 1280;
    private static long _quality = 65;
    private static int _fps = 10;
    private static volatile bool _paused;

    private static void Warn(string message)
    {
        Console.Error.WriteLine(message);
        Console.Error.Flush();
    }

    private static int Main()
    {
        try
        {
            SetProcessDPIAware();
        }
        catch
        {
            // Older Windows: ignore.
        }

        var input = new Thread(ReadCommands) { IsBackground = true };
        input.Start();

        Stream output = Console.OpenStandardOutput();
        var encoder = GetEncoder();
        var parameters = new EncoderParameters(1);

        var lastWidth = -1;
        var lastHeight = -1;

        while (true)
        {
            if (_paused)
            {
                Thread.Sleep(50);
                continue;
            }

            var left = GetSystemMetrics(SM_XVIRTUALSCREEN);
            var top = GetSystemMetrics(SM_YVIRTUALSCREEN);
            var width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            var height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (width <= 0 || height <= 0)
            {
                Thread.Sleep(100);
                continue;
            }

            var scale = Math.Min(1.0, (double)_targetWidth / width);
            var outWidth = Math.Max(2, (int)Math.Round(width * scale));
            var outHeight = Math.Max(2, (int)Math.Round(height * scale));
            if (outWidth != lastWidth || outHeight != lastHeight)
            {
                lastWidth = outWidth;
                lastHeight = outHeight;
                Warn(string.Format("screen {0}x{1} -> {2}x{3}", width, height, outWidth, outHeight));
            }

            try
            {
                using (var bitmap = new Bitmap(outWidth, outHeight, PixelFormat.Format24bppRgb))
                {
                    using (var graphics = Graphics.FromImage(bitmap))
                    {
                        graphics.CopyFromScreen(left, top, 0, 0, new Size(outWidth, outHeight), CopyPixelOperation.SourceCopy);
                    }

                    parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, _quality);
                    using (var buffer = new MemoryStream())
                    {
                        bitmap.Save(buffer, encoder, parameters);
                        var bytes = buffer.GetBuffer();
                        var length = (int)buffer.Length;
                        var header = new byte[4];
                        header[0] = (byte)(length & 0xFF);
                        header[1] = (byte)((length >> 8) & 0xFF);
                        header[2] = (byte)((length >> 16) & 0xFF);
                        header[3] = (byte)((length >> 24) & 0xFF);
                        output.Write(header, 0, 4);
                        output.Write(bytes, 0, length);
                        output.Flush();
                    }
                }
            }
            catch (Exception error)
            {
                Warn("capture failed: " + error.Message);
                Thread.Sleep(250);
            }

            var delay = Math.Max(16, 1000 / Math.Max(1, _fps));
            Thread.Sleep(delay);
        }
    }

    private static ImageCodecInfo GetEncoder()
    {
        foreach (var codec in ImageCodecInfo.GetImageEncoders())
        {
            if (codec.FormatID == ImageFormat.Jpeg.Guid)
            {
                return codec;
            }
        }

        throw new InvalidOperationException("jpeg encoder not found");
    }

    private static void ReadCommands()
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            try
            {
                Apply(line.Trim());
            }
            catch (Exception error)
            {
                Warn("command failed: " + error.Message);
            }
        }

        Environment.Exit(0);
    }

    private static void Apply(string line)
    {
        if (line.Length == 0)
        {
            return;
        }

        var space = line.IndexOf(' ');
        var command = space < 0 ? line : line.Substring(0, space);
        var rest = space < 0 ? string.Empty : line.Substring(space + 1);

        switch (command)
        {
            case "size":
            {
                var parts = rest.Split(' ');
                if (parts.Length >= 1) _targetWidth = Math.Max(320, Math.Min(3840, int.Parse(parts[0])));
                if (parts.Length >= 2) _quality = Math.Max(20, Math.Min(95, long.Parse(parts[1])));
                if (parts.Length >= 3) _fps = Math.Max(1, Math.Min(30, int.Parse(parts[2])));
                break;
            }

            case "move":
            {
                var parts = rest.Split(' ');
                var x = int.Parse(parts[0]);
                var y = int.Parse(parts[1]);
                MoveTo(x, y);
                break;
            }

            case "down":
            case "up":
            case "click":
            {
                var button = int.Parse(rest);
                var down = command != "up";
                if (command == "click")
                {
                    Button(button, true);
                    Button(button, false);
                }
                else
                {
                    Button(button, down);
                }

                break;
            }

            case "wheel":
            {
                Wheel(int.Parse(rest));
                break;
            }

            case "key":
            {
                var parts = rest.Split(' ');
                var vk = (ushort)int.Parse(parts[0]);
                var down = parts.Length < 2 || parts[1] == "1";
                Key(vk, down);
                break;
            }

            case "text":
            {
                var text = Encoding.UTF8.GetString(Convert.FromBase64String(rest));
                TypeText(text);
                break;
            }

            case "pause":
                _paused = true;
                break;

            case "resume":
                _paused = false;
                break;

            case "quit":
                Environment.Exit(0);
                break;
        }
    }

    private static void MoveTo(int x, int y)
    {
        var input = new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    dx = x,
                    dy = y,
                    dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    mouseData = 0,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };

        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void Button(int button, bool down)
    {
        uint flag;
        switch (button)
        {
            case 1: flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP; break;
            case 2: flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP; break;
            default: flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP; break;
        }

        var input = new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    dwFlags = flag,
                    mouseData = 0,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };

        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void Wheel(int delta)
    {
        var input = new INPUT
        {
            type = INPUT_MOUSE,
            u = new INPUTUNION
            {
                mi = new MOUSEINPUT
                {
                    mouseData = (uint)delta,
                    dwFlags = MOUSEEVENTF_WHEEL,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };

        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void Key(ushort vk, bool down)
    {
        var input = new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION
            {
                ki = new KEYBDINPUT
                {
                    wVk = vk,
                    wScan = 0,
                    dwFlags = down ? 0u : KEYEVENTF_KEYUP,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero
                }
            }
        };

        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    private static void TypeText(string text)
    {
        foreach (var symbol in text)
        {
            if (symbol == '\r')
            {
                continue;
            }

            var key = symbol == '\n' ? (ushort)13 : symbol;
            var down = new INPUT
            {
                type = INPUT_KEYBOARD,
                u = new INPUTUNION
                {
                    ki = new KEYBDINPUT
                    {
                        wVk = 0,
                        wScan = key,
                        dwFlags = KEYEVENTF_UNICODE,
                        time = 0,
                        dwExtraInfo = IntPtr.Zero
                    }
                }
            };

            var up = down;
            up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;

            SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
        }
    }
}
