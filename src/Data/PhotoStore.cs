namespace NetstorkWeb.Data;

public record PhotoList(bool Enabled, List<string> Photos, List<string> Other);

/// <summary>
/// Zdjęcia obiektów w katalogu dokumentów NetStork: Documents/{Tabela}_{id}_docs, np. FiberSplice_95_docs.
/// Program na PC widzi te same pliki, więc niczego nie zapisujemy w bazie. Plików nie zmieniamy ani nie usuwamy.
/// </summary>
public class PhotoStore(IConfiguration cfg, TimeProvider clock)
{
    public const long MaxBytes = 20 * 1024 * 1024;

    private static readonly Dictionary<string, string> Types = new(StringComparer.OrdinalIgnoreCase)
    {
        [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg", [".png"] = "image/png",
        [".gif"] = "image/gif", [".webp"] = "image/webp", [".bmp"] = "image/bmp",
    };

    private string? Root => cfg["Documents:Path"] is { Length: > 0 } p ? p : null;

    public PhotoList List(string table, int id)
    {
        if (Root == null) return new PhotoList(false, [], []);
        var dir = new DirectoryInfo(Folder(table, id));
        if (!dir.Exists) return new PhotoList(true, [], []);
        var files = dir.EnumerateFiles()
            .Where(f => !f.Name.StartsWith('.') && !f.Name.Equals("Thumbs.db", StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(f => f.LastWriteTimeUtc).Select(f => f.Name).ToLookup(n => Types.ContainsKey(Path.GetExtension(n)));
        return new PhotoList(true, [.. files[true]], [.. files[false]]);
    }

    public (string Path, string Type)? Find(string table, int id, string name)
    {
        // Nazwa przychodzi z przeglądarki i nie może wyprowadzić poza katalog obiektu.
        if (Root == null || name.IndexOfAny(['/', '\\', '\0']) >= 0 || !Types.TryGetValue(Path.GetExtension(name), out var type)) return null;
        var path = Path.Combine(Folder(table, id), name);
        return File.Exists(path) ? (path, type) : null;
    }

    /// <summary>Zapisuje zdjęcie JPEG lub PNG pod nową nazwą z datą i loginem. Zwraca tę nazwę albo null, gdy to nie zdjęcie.</summary>
    public async Task<string?> SaveAsync(string table, int id, string user, byte[] data)
    {
        var ext = data.AsSpan().StartsWith((ReadOnlySpan<byte>)[0xFF, 0xD8, 0xFF]) ? ".jpg"
            : data.AsSpan().StartsWith((ReadOnlySpan<byte>)[0x89, 0x50, 0x4E, 0x47]) ? ".png" : null;
        if (ext == null) return null;
        var dir = Folder(table, id);
        Directory.CreateDirectory(dir);
        var stem = $"{clock.GetLocalNow():yyyy-MM-dd_HHmmss}_{new string(user.Where(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '.').ToArray())}";
        for (var i = 1; ; i++)
        {
            var name = stem + (i == 1 ? "" : $"-{i}") + ext;
            var path = Path.Combine(dir, name);
            FileStream file;
            try { file = new FileStream(path, FileMode.CreateNew, FileAccess.Write); } // nigdy nie nadpisuje
            catch (IOException) when (File.Exists(path)) { continue; }
            try { await using (file) await file.WriteAsync(data); }
            catch { File.Delete(path); throw; } // bez urwanych plików, np. gdy skończy się miejsce
            return name;
        }
    }

    private string Folder(string table, int id)
    {
        // Pusty katalog oznacza, że NAS nie jest podłączony. Bez tego zdjęcia zniknęłyby z widoku bez wyjaśnienia.
        if (!Directory.Exists(Root) || !Directory.EnumerateFileSystemEntries(Root).Any())
            throw new IOException("Dysk ze zdjęciami jest niedostępny.");
        return Path.Combine(Root, $"{table}_{id}_docs");
    }
}
