export const CREATE_FILE = `
  [StructLayout(LayoutKind.Sequential)] struct FileInfo {
    public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh,
      volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
  }
  [D("kernel32", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint access, uint share, H security, uint disposition, uint flags, H template);
  [D("kernel32", SetLastError=true)] static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, out FileInfo info);
  public class CreateResult { public string dev, ino, error; public bool created; }
  public static CreateResult CreateNew(string path, byte[] bytes) {
    var r = new CreateResult();
    const uint CREATE_NEW = 1, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    using (var h = CreateFileW(path, 0x40000000, 1, H.Zero, CREATE_NEW, FILE_FLAG_OPEN_REPARSE_POINT, H.Zero)) {
      if (h.IsInvalid) {
        var e = new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        r.error = "CreateFileW (" + e.NativeErrorCode + "): " + e.Message; return r;
      }
      r.created = true;
      try {
        FileInfo info;
        if (!GetFileInformationByHandle(h, out info)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        r.dev = info.volume.ToString(); r.ino = (((ulong)info.indexHigh << 32) | info.indexLow).ToString();
        using (var stream = new System.IO.FileStream(h, System.IO.FileAccess.Write)) {
          stream.Write(bytes, 0, bytes.Length); stream.Flush(true);
        }
      } catch (Exception e) { r.error = e.Message; }
    }
    return r;
  }
`;
