using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using STATSTG = System.Runtime.InteropServices.ComTypes.STATSTG;

[ComImport, Guid("0000000b-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPrismStorage {
    void CreateStream([MarshalAs(UnmanagedType.LPWStr)] string name, uint mode, uint reserved1, uint reserved2, out IStream stream);
    void OpenStream([MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr reserved1, uint mode, uint reserved2, out IStream stream);
    void CreateStorage([MarshalAs(UnmanagedType.LPWStr)] string name, uint mode, uint reserved1, uint reserved2, out IPrismStorage storage);
    void OpenStorage([MarshalAs(UnmanagedType.LPWStr)] string name, IPrismStorage priority, uint mode, IntPtr exclude, uint reserved, out IPrismStorage storage);
    void CopyTo(uint excludeCount, IntPtr excludeIids, IntPtr excludeNames, IPrismStorage destination);
    void MoveElementTo([MarshalAs(UnmanagedType.LPWStr)] string name, IPrismStorage destination, [MarshalAs(UnmanagedType.LPWStr)] string newName, uint flags);
    void Commit(uint flags);
    void Revert();
    void EnumElements(uint reserved1, IntPtr reserved2, uint reserved3, out IntPtr enumerator);
    void DestroyElement([MarshalAs(UnmanagedType.LPWStr)] string name);
    void RenameElement([MarshalAs(UnmanagedType.LPWStr)] string oldName, [MarshalAs(UnmanagedType.LPWStr)] string newName);
    void SetElementTimes([MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr creation, IntPtr access, IntPtr modification);
    void SetClass(ref Guid clsid);
    void SetStateBits(uint stateBits, uint mask);
    void Stat(out STATSTG stat, uint flags);
}

public static class PrismOleStorage {
    [DllImport("ole32.dll", CharSet=CharSet.Unicode)]
    static extern int StgOpenStorage(string name, IPrismStorage priority, uint mode, IntPtr exclude, uint reserved, out IPrismStorage storage);
    [DllImport("ole32.dll", CharSet=CharSet.Unicode)]
    static extern int StgCreateDocfile(string name, uint mode, uint reserved, out IPrismStorage storage);
    static void Release(object obj) { if(obj != null && Marshal.IsComObject(obj)) Marshal.FinalReleaseComObject(obj); }
    static void Put(IPrismStorage storage, string name, byte[] data, bool create) {
        IStream stream = null;
        IntPtr count = Marshal.AllocCoTaskMem(4);
        try {
            if(create) storage.CreateStream(name, 0x1012, 0, 0, out stream);
            else storage.OpenStream(name, IntPtr.Zero, 0x12, 0, out stream);
            stream.SetSize(data.LongLength);
            stream.Seek(0, 0, IntPtr.Zero);
            Marshal.WriteInt32(count, 0);
            stream.Write(data, data.Length, count);
            if(Marshal.ReadInt32(count) != data.Length) throw new IOException("Short structured-storage write");
            stream.Commit(0);
        } finally { Marshal.FreeCoTaskMem(count); Release(stream); }
    }
    public static byte[] Read(string path, string name) {
        IPrismStorage storage=null; IStream stream=null;
        IntPtr count=Marshal.AllocCoTaskMem(4);
        try {
            Marshal.ThrowExceptionForHR(StgOpenStorage(path,null,0x10,IntPtr.Zero,0,out storage));
            storage.OpenStream(name,IntPtr.Zero,0x10,0,out stream);
            STATSTG stat;stream.Stat(out stat,1);
            if(stat.cbSize<0 || stat.cbSize>64*1024*1024) throw new IOException("Invalid stream length");
            byte[] data=new byte[(int)stat.cbSize];stream.Read(data,data.Length,count);
            if(Marshal.ReadInt32(count)!=data.Length)throw new IOException("Short structured-storage read");
            return data;
        } finally { Marshal.FreeCoTaskMem(count);Release(stream);Release(storage); }
    }
    public static void ReplaceCopy(string source, string output, string name, byte[] data) {
        if(Path.GetFullPath(source).Equals(Path.GetFullPath(output),StringComparison.OrdinalIgnoreCase))throw new IOException("Source must not be overwritten");
        File.Copy(source,output,false);
        IPrismStorage storage=null;
        try {
            Marshal.ThrowExceptionForHR(StgOpenStorage(output,null,0x12,IntPtr.Zero,0,out storage));
            Put(storage,name,data,false);storage.Commit(0);
        } finally {Release(storage);}
        byte[] actual=Read(output,name);
        if(actual.Length!=data.Length)throw new IOException("Stream readback size differs");
        for(int i=0;i<data.Length;i++)if(actual[i]!=data[i])throw new IOException("Stream readback differs");
    }
    public static void CreateFixture(string path) {
        if(File.Exists(path))throw new IOException("Fixture already exists");
        IPrismStorage storage=null;
        try {
            Marshal.ThrowExceptionForHR(StgCreateDocfile(path,0x1012,0,out storage));
            Put(storage,"CONTENTS",new byte[]{1,2,3,4},true);
            Put(storage,"\u0001CompObj",new byte[]{5,6,7,8},true);
            Put(storage,"\u0002OlePres000",new byte[5000],true);
            storage.Commit(0);
        } finally {Release(storage);}
    }
}
