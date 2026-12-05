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
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint period);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool StretchBlt(IntPtr destDc, int destX, int destY, int destWidth, int destHeight, IntPtr srcDc, int srcX, int srcY, int srcWidth, int srcHeight, int rop);
    [DllImport("gdi32.dll")] private static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool BitBlt(IntPtr destDc, int destX, int destY, int width, int height, IntPtr srcDc, int srcX, int srcY, int rop);

    private const int SRCCOPY = 0x00CC0020;
    private const int STRETCH_COLORONCOLOR = 3;

    // --------------------------------------------------------- GDI DIB buffers
    //
    // Capturing into DIB sections and scaling with StretchBlt keeps everything
    // inside GDI. GDI+ is only used to encode the finished DIB into JPEG.

    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO info, uint usage, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr obj);

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public int Size;
        public int Width;
        public int Height;
        public short Planes;
        public short BitCount;
        public int Compression;
        public int SizeImage;
        public int XPelsPerMeter;
        public int YPelsPerMeter;
        public int ClrUsed;
        public int ClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER Header;
        public int Colors;
    }

    private static IntPtr _screenDc;
    private static IntPtr memDc;
    private static IntPtr memDib;
    private static IntPtr memBits;
    private static IntPtr[] stripDcs;
    private static IntPtr[] stripDibs;
    private static IntPtr[] stripBits;
    private static int[] stripHeights;
    private static int[] stripStrides;
    private static int laneCount;

    private static int StrideOf(int width)
    {
        return ((width * 3 + 3) / 4) * 4;
    }

    private static IntPtr CreateDib(int width, int height, out IntPtr bits)
    {
        var info = new BITMAPINFO();
        info.Header.Size = 40;
        info.Header.Width = width;
        info.Header.Height = -height;
        info.Header.Planes = 1;
        info.Header.BitCount = 24;
        info.Header.Compression = 0;
        info.Header.SizeImage = StrideOf(width) * height;
        return CreateDIBSection(_screenDc, ref info, 0, out bits, IntPtr.Zero, 0);
    }

    private static void DisposeGdi()
    {
        if (stripDcs != null)
        {
            foreach (var dc in stripDcs)
            {
                if (dc != IntPtr.Zero) DeleteDC(dc);
            }
        }

        if (stripDibs != null)
        {
            foreach (var dib in stripDibs)
            {
                if (dib != IntPtr.Zero) DeleteObject(dib);
            }
        }

        stripDcs = null;
        stripDibs = null;
        stripBits = null;
        stripHeights = null;
        stripStrides = null;
        laneCount = 0;
        if (memDc != IntPtr.Zero)
        {
            DeleteDC(memDc);
            memDc = IntPtr.Zero;
        }

        if (memDib != IntPtr.Zero)
        {
            DeleteObject(memDib);
            memDib = IntPtr.Zero;
        }
    }

    // ------------------------------------------------------------ DXGI capture
    //
    // Desktop Duplication gives us dirty rectangles so we only BitBlt the parts
    // of the screen that actually changed. It is optional: if anything in the
    // chain fails we fall back to full GDI captures.

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr featureLevels, uint featureLevelsCount, uint sdkVersion, out IntPtr device, out uint featureLevel, out IntPtr context);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetAdapterFn(IntPtr self, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumOutputsFn(IntPtr self, uint index, out IntPtr output);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DuplicateOutputFn(IntPtr self, IntPtr device, IntPtr duplicateOut);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AcquireFrameFn(IntPtr self, uint timeout, IntPtr frameInfo, out IntPtr resource);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DirtyRectsFn(IntPtr self, uint bufferSize, IntPtr rects, ref uint required);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ReleaseFrameFn(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetOutputDescFn(IntPtr self, IntPtr desc);

    private static Guid IidDxgiDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
    private static Guid IidOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");

    private struct RectI
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    private static int _dxgiState; // 0 = untried, 1 = active, 2 = unavailable
    private static IntPtr _d3dDevice;
    private static IntPtr _duplication;
    private static IntPtr _frameInfo;
    private static IntPtr _rectBuffer;
    private static int _outputLeft;
    private static int _outputTop;
    private static int _pointerX = int.MinValue;
    private static int _pointerY = int.MinValue;
    private static int _statFrames;
    private static int _statWait;
    private static int _statNoChange;
    private static double _statMs;
    private static readonly RectI[] _rects = new RectI[2048];
    private static int _rectCount;
    private static int _viewLeft;
    private static int _viewTop;
    private static int _viewWidth;
    private static int _viewHeight;

    private static IntPtr Slot(IntPtr obj, int index)
    {
        return Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), index * IntPtr.Size);
    }

    private static T Fn<T>(IntPtr obj, int index) where T : class
    {
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Slot(obj, index), typeof(T));
    }

    private static bool TryInitDxgi()
    {
        try
        {
            IntPtr device;
            IntPtr context;
            uint level;
            var hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
            if (hr < 0) return false;

            IntPtr dxgiDevice;
            hr = Marshal.QueryInterface(device, ref IidDxgiDevice, out dxgiDevice);
            if (hr < 0) return false;

            IntPtr adapter;
            hr = Fn<GetAdapterFn>(dxgiDevice, 7)(dxgiDevice, out adapter);
            if (hr < 0 || adapter == IntPtr.Zero) return false;

            IntPtr output;
            hr = Fn<EnumOutputsFn>(adapter, 7)(adapter, 0, out output);
            if (hr < 0 || output == IntPtr.Zero) return false;

            IntPtr output1;
            hr = Marshal.QueryInterface(output, ref IidOutput1, out output1);
            if (hr < 0) return false;

            var holder = Marshal.AllocHGlobal(IntPtr.Size);
            try
            {
                Marshal.WriteIntPtr(holder, IntPtr.Zero);
                hr = Fn<DuplicateOutputFn>(output1, 22)(output1, device, holder);
                _duplication = Marshal.ReadIntPtr(holder);
            }
            finally
            {
                Marshal.FreeHGlobal(holder);
            }

            if (hr < 0 || _duplication == IntPtr.Zero) return false;

            var desc = Marshal.AllocHGlobal(128);
            try
            {
                Fn<GetOutputDescFn>(output1, 7)(output1, desc);
                _outputLeft = Marshal.ReadInt32(desc, 64);
                _outputTop = Marshal.ReadInt32(desc, 68);
            }
            finally
            {
                Marshal.FreeHGlobal(desc);
            }

            _d3dDevice = device;
            _frameInfo = Marshal.AllocHGlobal(256);
            _rectBuffer = Marshal.AllocHGlobal(16 * 2048);
            Warn(string.Format("dxgi duplication active (output at {0},{1})", _outputLeft, _outputTop));
            return true;
        }
        catch (Exception error)
        {
            Warn("dxgi init failed: " + error.Message);
            return false;
        }
    }

    private static bool EnsureDxgi()
    {
        if (_dxgiState == 1) return true;
        if (_dxgiState == 2) return false;
        if (TryInitDxgi())
        {
            _dxgiState = 1;
            return true;
        }

        _dxgiState = 2;
        return false;
    }

    private static void AddRect(int left, int top, int right, int bottom)
    {
        if (_rectCount >= _rects.Length) return;
        var x0 = Math.Max(0, left - _viewLeft);
        var y0 = Math.Max(0, top - _viewTop);
        var x1 = Math.Min(_viewWidth, right - _viewLeft);
        var y1 = Math.Min(_viewHeight, bottom - _viewTop);
        if (x1 - x0 < 1 || y1 - y0 < 1) return;
        _rects[_rectCount].Left = x0;
        _rects[_rectCount].Top = y0;
        _rects[_rectCount].Right = x1;
        _rects[_rectCount].Bottom = y1;
        _rectCount++;
    }

    private static bool RectsTouch(RectI a, RectI b)
    {
        return a.Left <= b.Right && b.Left <= a.Right && a.Top <= b.Bottom && b.Top <= a.Bottom;
    }

    private static RectI Union(RectI a, RectI b)
    {
        var result = new RectI();
        result.Left = Math.Min(a.Left, b.Left);
        result.Top = Math.Min(a.Top, b.Top);
        result.Right = Math.Max(a.Right, b.Right);
        result.Bottom = Math.Max(a.Bottom, b.Bottom);
        return result;
    }

    private static void MergeRects()
    {
        var changed = true;
        while (changed && _rectCount > 1)
        {
            changed = false;
            for (var i = 0; i < _rectCount && !changed; i++)
            {
                for (var j = i + 1; j < _rectCount; j++)
                {
                    if (!RectsTouch(_rects[i], _rects[j])) continue;
                    _rects[i] = Union(_rects[i], _rects[j]);
                    _rects[j] = _rects[_rectCount - 1];
                    _rectCount--;
                    changed = true;
                    break;
                }
            }
        }
    }

    /// <summary>Collects changed screen regions. Returns false when nothing changed.</summary>
    private static bool AcquireRegions(out bool fullFrame)
    {
        fullFrame = false;
        var acquire = Fn<AcquireFrameFn>(_duplication, 8);
        IntPtr resource;
        var code = acquire(_duplication, 8, _frameInfo, out resource);
        if (code != 0)
        {
            if (code == unchecked((int)0x887A0026) || code == unchecked((int)0x887A0005))
            {
                Warn("dxgi lost, resetting");
                _dxgiState = 0;
                _duplication = IntPtr.Zero;
                fullFrame = true;
                return true;
            }

            return false;
        }

        _rectCount = 0;
        try
        {
            uint required = 16 * 2048;
            var dirty = Fn<DirtyRectsFn>(_duplication, 9);
            var rectHr = dirty(_duplication, 16 * 2048, _rectBuffer, ref required);
            if (rectHr == 0 && required > 0)
            {
                var count = (int)(required / 16);
                if (count >= _rects.Length)
                {
                    fullFrame = true;
                }
                else
                {
                    for (var index = 0; index < count; index++)
                    {
                        var offset = index * 16;
                        AddRect(
                            Marshal.ReadInt32(_rectBuffer, offset),
                            Marshal.ReadInt32(_rectBuffer, offset + 4),
                            Marshal.ReadInt32(_rectBuffer, offset + 8),
                            Marshal.ReadInt32(_rectBuffer, offset + 12));
                    }
                }
            }

            // The duplicated surface has no cursor, but our BitBlt does. Include
            // the old and new pointer areas so the cursor moves without trails.
            var pointerX = Marshal.ReadInt32(_frameInfo, 28);
            var pointerY = Marshal.ReadInt32(_frameInfo, 32);
            var pointerVisible = Marshal.ReadInt32(_frameInfo, 36);
            if (pointerVisible != 0)
            {
                if (pointerX != _pointerX || pointerY != _pointerY)
                {
                    AddRect(pointerX + _outputLeft - 24, pointerY + _outputTop - 24, pointerX + _outputLeft + 72, pointerY + _outputTop + 72);
                    if (_pointerX != int.MinValue)
                    {
                        AddRect(_pointerX + _outputLeft - 24, _pointerY + _outputTop - 24, _pointerX + _outputLeft + 72, _pointerY + _outputTop + 72);
                    }

                    _pointerX = pointerX;
                    _pointerY = pointerY;
                }
            }
        }
        finally
        {
            Fn<ReleaseFrameFn>(_duplication, 14)(_duplication);
            if (resource != IntPtr.Zero) Marshal.Release(resource);
        }

        if (fullFrame) return true;
        if (_rectCount == 0) return false;

        long area = 0;
        for (var index = 0; index < _rectCount; index++)
        {
            area += (long)(_rects[index].Right - _rects[index].Left) * (_rects[index].Bottom - _rects[index].Top);
        }

        if (area > (long)_viewWidth * _viewHeight / 2)
        {
            fullFrame = true;
        }

        return true;
    }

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

        try
        {
            timeBeginPeriod(1);
        }
        catch
        {
            // Timer resolution is only an optimisation.
        }

        var input = new Thread(ReadCommands) { IsBackground = true };
        input.Start();

        Stream output = Console.OpenStandardOutput();
        var encoder = GetEncoder();

        var lastWidth = -1;
        var lastHeight = -1;
        var stripCount = 0;
        var stripHeight = 0;
        MemoryStream[] stripBuffers = null;
        EncoderParameters[] stripParameters = null;
        var header = new byte[9];
        var stripHeader = new byte[8];
        var stopwatch = new System.Diagnostics.Stopwatch();
        var quality = -1L;

        while (true)
        {
            if (_paused)
            {
                Thread.Sleep(20);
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
            var lanes = outWidth >= 1200 ? 2 : 1;
            if (outWidth != lastWidth || outHeight != lastHeight || lanes != stripCount || laneCount != lanes)
            {
                DisposeGdi();
                stripCount = lanes;
                laneCount = lanes;
                stripHeight = (int)Math.Ceiling((double)outHeight / stripCount);
                stripBuffers = new MemoryStream[stripCount];
                stripParameters = new EncoderParameters[stripCount];
                stripDcs = new IntPtr[stripCount];
                stripDibs = new IntPtr[stripCount];
                stripBits = new IntPtr[stripCount];
                stripHeights = new int[stripCount];
                stripStrides = new int[stripCount];
                if (_screenDc == IntPtr.Zero) _screenDc = GetDC(IntPtr.Zero);
                memDib = CreateDib(width, height, out memBits);
                memDc = CreateCompatibleDC(_screenDc);
                SelectObject(memDc, memDib);
                for (var index = 0; index < stripCount; index++)
                {
                    var laneHeight = index == stripCount - 1 ? outHeight - index * stripHeight : stripHeight;
                    stripHeights[index] = laneHeight;
                    stripStrides[index] = StrideOf(outWidth);
                    stripDibs[index] = CreateDib(outWidth, laneHeight, out stripBits[index]);
                    stripDcs[index] = CreateCompatibleDC(_screenDc);
                    SelectObject(stripDcs[index], stripDibs[index]);
                    stripBuffers[index] = new MemoryStream(1 << 18);
                    stripParameters[index] = new EncoderParameters(1);
                    stripParameters[index].Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, _quality);
                }
                lastWidth = outWidth;
                lastHeight = outHeight;
                Warn(string.Format("screen {0}x{1} -> {2}x{3} strips={4}", width, height, outWidth, outHeight, stripCount));
            }

            stopwatch.Restart();

            _viewLeft = left;
            _viewTop = top;
            _viewWidth = width;
            _viewHeight = height;

            var fullFrame = !EnsureDxgi();
            if (!fullFrame && !AcquireRegions(out fullFrame))
            {
                Thread.Sleep(1);
                continue;
            }

            try
            {
                if (_screenDc == IntPtr.Zero) _screenDc = GetDC(IntPtr.Zero);
                if (_screenDc == IntPtr.Zero) throw new InvalidOperationException("GetDC failed");

                if (fullFrame)
                {
                    BitBlt(memDc, 0, 0, width, height, _screenDc, left, top, SRCCOPY);
                }
                else
                {
                    for (var index = 0; index < _rectCount; index++)
                    {
                        var rect = _rects[index];
                        BitBlt(memDc, rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, _screenDc, left + rect.Left, top + rect.Top, SRCCOPY);
                    }
                }

                for (var index = 0; index < stripCount; index++)
                {
                    var laneHeight = stripHeights[index];
                    var srcTop = (int)Math.Round((double)index * stripHeight * height / outHeight);
                    var srcHeight = (int)Math.Round((double)laneHeight * height / outHeight);
                    if (index == stripCount - 1) srcHeight = height - srcTop;
                    SetStretchBltMode(stripDcs[index], STRETCH_COLORONCOLOR);
                    StretchBlt(stripDcs[index], 0, 0, outWidth, laneHeight, memDc, 0, srcTop, width, srcHeight, SRCCOPY);
                }

                if (quality != _quality)
                {
                    quality = _quality;
                    for (var index = 0; index < stripCount; index++)
                    {
                        stripParameters[index].Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                    }
                }

                System.Threading.Tasks.Parallel.For(0, stripCount, (index) =>
                {
                    stripBuffers[index].SetLength(0);
                    using (var bitmap = new Bitmap(outWidth, stripHeights[index], stripStrides[index], PixelFormat.Format24bppRgb, stripBits[index]))
                    {
                        bitmap.Save(stripBuffers[index], encoder, stripParameters[index]);
                    }
                });

                header[0] = (byte)'L';
                header[1] = (byte)'S';
                header[2] = (byte)'F';
                header[3] = (byte)'2';
                header[4] = (byte)(outWidth & 0xFF);
                header[5] = (byte)((outWidth >> 8) & 0xFF);
                header[6] = (byte)(outHeight & 0xFF);
                header[7] = (byte)((outHeight >> 8) & 0xFF);
                header[8] = (byte)stripCount;
                output.Write(header, 0, 9);

                for (var index = 0; index < stripCount; index++)
                {
                    var y = index == stripCount - 1 ? outHeight - stripHeights[index] : index * stripHeight;
                    var laneHeight = stripHeights[index];
                    var length = (int)stripBuffers[index].Length;
                    stripHeader[0] = (byte)(y & 0xFF);
                    stripHeader[1] = (byte)((y >> 8) & 0xFF);
                    stripHeader[2] = (byte)(laneHeight & 0xFF);
                    stripHeader[3] = (byte)((laneHeight >> 8) & 0xFF);
                    stripHeader[4] = (byte)(length & 0xFF);
                    stripHeader[5] = (byte)((length >> 8) & 0xFF);
                    stripHeader[6] = (byte)((length >> 16) & 0xFF);
                    stripHeader[7] = (byte)((length >> 24) & 0xFF);
                    output.Write(stripHeader, 0, 8);
                    output.Write(stripBuffers[index].GetBuffer(), 0, length);
                }

                output.Flush();
                _statFrames++;
                _statMs += stopwatch.Elapsed.TotalMilliseconds;
                if (_statFrames >= 60)
                {
                    Warn(string.Format("perf: 60 frames, avg {0:F1}ms, waits {1}, nochange {2}", _statMs / 60, _statWait, _statNoChange));
                    _statFrames = 0; _statMs = 0; _statWait = 0; _statNoChange = 0;
                }
            }
            catch (Exception error)
            {
                Warn("capture failed: " + error.Message);
                Thread.Sleep(250);
                continue;
            }

            var budget = 1000 / Math.Max(1, _fps);
            var spent = (int)stopwatch.ElapsedMilliseconds;
            var rest = budget - spent;
            if (rest > 1)
            {
                Thread.Sleep(rest);
            }
            else if (rest > 0)
            {
                Thread.Yield();
            }
        }
    }

    private static void DisposeStrips(Graphics[] graphics, Bitmap[] bitmaps)
    {
        if (graphics != null)
        {
            foreach (var item in graphics)
            {
                if (item != null) item.Dispose();
            }
        }

        if (bitmaps != null)
        {
            foreach (var item in bitmaps)
            {
                if (item != null) item.Dispose();
            }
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
                if (parts.Length >= 3) _fps = Math.Max(1, Math.Min(60, int.Parse(parts[2])));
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
