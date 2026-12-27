using System;
using System.IO;
using System.Text;

internal static class OleStorageMain {
    static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if (args.Length != 3) throw new ArgumentException("Expected source OLE, output OLE and payload paths");
            for (int i = 0; i < args.Length; i++) {
                if (!Path.IsPathRooted(args[i])) throw new ArgumentException("All helper paths must be absolute");
            }
            FileInfo payloadInfo = new FileInfo(args[2]);
            if (payloadInfo.Length < 12 || payloadInfo.Length > 32 * 1024 * 1024) throw new IOException("Invalid payload length");
            byte[] payload = File.ReadAllBytes(args[2]);
            if (BitConverter.ToUInt32(payload, 0) != payload.Length - 4 || Encoding.ASCII.GetString(payload, 4, 8) != "PCFFGRA4") {
                throw new IOException("Payload is not a length-prefixed native Prism project");
            }
            PrismOleStorage.ReplaceCopy(args[0], args[1], "CONTENTS", payload);
            Console.WriteLine("Structured-storage replacement verified.");
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine("OLE helper failed: " + error.GetType().Name + ": " + error.Message);
            return 1;
        }
    }
}
