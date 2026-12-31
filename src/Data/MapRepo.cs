using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.Data.SqlClient;

namespace NetstorkWeb.Data;

public record Layer(string Key, string Table, string Column, string Title, string Color, bool Visible, int MinZoom)
{
    /// <summary>Dodatkowy warunek SQL, gdy warstwa pokazuje tylko część tabeli.</summary>
    [JsonIgnore] public string? Filter { get; init; }
}
public record ColMeta(string Table, string Name, string Type);
public record ObjRef(string Table, int Id, string Label);
public record Field(string Name, string Value, ObjRef? Link);
public record RelatedGroup(string Table, string Via, int Count, List<RelatedRow> Rows);
public record RelatedRow(ObjRef Self, List<ObjRef> Others, string Extra);
public record OntBuilding(int Id, string Address, double Lat, double Lng, List<string> Serials);
public record ObjectCard(string Table, string Title, int Id, string Label, List<Field> Fields, List<RelatedGroup> Related, bool HasGeometry)
{
    /// <summary>Oznaczenie, które można zmienić na karcie. Null = tego obiektu nie edytujemy.</summary>
    public EditableLabel? Edit { get; init; }
}
public record EditableLabel(string Value, int? MaxLength);
public enum SaveResult { Saved, NotFound, Conflict, NotUnique }

/// <summary>
/// Odczyt danych mapy z bazy NetStork (MS SQL, kolumny geography).
/// Struktura bazy jest wczytywana raz z INFORMATION_SCHEMA i trzymana w pamięci.
/// </summary>
public class MapRepo
{
    private readonly string _cs;
    private readonly IConfiguration _cfg;
    private readonly SemaphoreSlim _lock = new(1, 1);
    private Dictionary<string, List<ColMeta>>? _cols; // tabela -> kolumny
    private Dictionary<string, string>? _tableByLower;
    private List<Layer>? _layers;

    // Nazwy po polsku i kolory warstw. Tabele spoza listy też trafią na mapę, z kolorem z palety.
    public static readonly Dictionary<string, (string Title, string Color, bool Visible, int Order)> Known = new(StringComparer.OrdinalIgnoreCase)
    {
        ["FiberCable"] = ("Kable światłowodowe", "#d7191c", true, 1),
        ["UndergroundRoute"] = ("Trasy podziemne (kanalizacja)", "#2c7fb8", true, 2),
        ["AerialRoute"] = ("Trasy napowietrzne", "#7b3294", true, 3),
        ["CopperCable"] = ("Kable miedziane", "#a6611a", false, 4),
        ["CoaxialCable"] = ("Kable koncentryczne", "#e66101", false, 5),
        ["Radioline"] = ("Radiolinie", "#5e3c99", false, 6),
        ["Building"] = ("Budynki", "#f4a582", true, 7),
        ["UUB"] = ("Studnie", "#1a1a1a", true, 8),
        ["FiberSplice"] = ("Mufy / przełącznice", "#e41a1c", true, 9),
        ["Cabinet"] = ("Szafy", "#4daf4a", true, 10),
        ["Pole"] = ("Słupy", "#8c510a", true, 11),
        ["CableHub"] = ("Złącza kablowe", "#377eb8", false, 12),
        ["DP"] = ("Punkty dystrybucyjne", "#984ea3", false, 13),
        ["CopperSplice"] = ("Mufy miedziane", "#a6611a", false, 14),
        ["FigureEight"] = ("Zapasy kabla", "#ff7f00", false, 15),
        ["Camera"] = ("Kamery", "#666666", false, 16),
        ["Hub"] = ("Węzły", "#08519c", true, 12),
        ["InfrastructureNode"] = ("Węzły infrastruktury", "#6a51a3", false, 13),
        ["EntryPoint"] = ("Wejścia do budynków", "#525252", false, 17),
        ["Antenna"] = ("Anteny", "#5e3c99", false, 18),
        ["AddressPoint"] = ("Punkty adresowe", "#969696", false, 20),
        ["Lot"] = ("Działki", "#bdbdbd", false, 21),
        ["NetworkReach"] = ("Zasięg sieci", "#41ab5d", false, 22),
        ["Note"] = ("Notatki", "#fd8d3c", false, 23),
        ["Project"] = ("Projekty", "#999999", false, 30),
        ["Event"] = ("Zdarzenia", "#ff0000", false, 31),
    };

    // Skróty używane w nazwach kolumn *_id, których nie da się zgadnąć z nazwy tabeli.
    private static readonly Dictionary<string, string> Alias = new(StringComparer.OrdinalIgnoreCase)
    {
        ["ur"] = "UndergroundRoute", ["uur"] = "UndergroundRoute", ["ar"] = "AerialRoute", ["uub"] = "UUB",
        ["in"] = "InfrastructureNode", ["rou"] = "RightOfUse", ["ct"] = "CableTray", ["ct_cross"] = "CableTrayCross",
        ["owner"] = "Company", ["leaseholder"] = "Company", ["managing_company"] = "Company",
        ["maintenance_provider"] = "Company", ["contractor"] = "Contractor", ["physical_status"] = "PhysicalStatus",
        ["sc"] = "Structure_Cable", ["pc"] = "Pipe_Cable", ["snode"] = "SNode", ["vertical_ep"] = "VerticalEntryPoint",
        ["end_device"] = "CopperEndDevice", ["cable_hub"] = "CableHub", ["cablehub"] = "CableHub",
        ["infrastructure_node"] = "InfrastructureNode", ["cable_tray_cross"] = "CableTrayCross",
    };

    private static readonly string[] Palette = ["#1b9e77", "#d95f02", "#7570b3", "#e7298a", "#66a61e", "#e6ab02", "#a6761d", "#666666"];
    private static readonly string[] DisplayCols = ["label", "value_pl", "value", "name", "name_pl", "number", "fid"];

    public MapRepo(IConfiguration cfg)
    {
        _cfg = cfg;
        _cs = cfg.GetConnectionString("Netstork") ?? throw new InvalidOperationException("Brak ConnectionStrings:Netstork");
    }

    private async Task<SqlConnection> OpenAsync()
    {
        var c = new SqlConnection(_cs);
        await c.OpenAsync();
        return c;
    }

    private static string Q(string ident) => "[" + ident.Replace("]", "]]") + "]";

    private async Task EnsureSchemaAsync()
    {
        if (_cols != null) return;
        await _lock.WaitAsync();
        try
        {
            if (_cols != null) return;
            var cols = new Dictionary<string, List<ColMeta>>(StringComparer.OrdinalIgnoreCase);
            await using var con = await OpenAsync();
            await using var cmd = new SqlCommand(@"SELECT c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE
                FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t
                  ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
                WHERE c.TABLE_SCHEMA = 'dbo' AND t.TABLE_TYPE = 'BASE TABLE'
                ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION", con);
            await using (var r = await cmd.ExecuteReaderAsync())
                while (await r.ReadAsync())
                {
                    var t = r.GetString(0);
                    if (!cols.TryGetValue(t, out var l)) cols[t] = l = [];
                    l.Add(new ColMeta(t, r.GetString(1), r.GetString(2)));
                }
            _tableByLower = cols.Keys.ToDictionary(k => k.Replace("_", "").ToLowerInvariant(), k => k);

            var layers = new List<Layer>();
            int pal = 0;
            foreach (var (table, list) in cols)
                foreach (var c in list.Where(c => c.Type == "geography" && !c.Name.Contains("text")))
                {
                    var known = Known.TryGetValue(table, out var k);
                    var title = known ? k.Title : table;
                    if (c.Name == "area") title += " – obrys";
                    else if (c.Name != "location" && c.Name != "line") title += $" ({c.Name})";
                    // Budynek może mieć sam punkt bez obrysu, więc budynki mają włączone obie warstwy.
                    var hasArea = list.Any(x => x.Name == "area" && x.Type == "geography");
                    layers.Add(new Layer($"{table}.{c.Name}", table, c.Name, title,
                        known ? k.Color : Palette[pal++ % Palette.Length],
                        known && k.Visible && (c.Name is "line" or "area" || (c.Name == "location" && (!hasArea || table == "Building"))),
                        c.Name == "area" && table == "Project" ? 0 : 14));
                }
            SplitBySplice(layers, cols, "Pole", "pole_id", "Słupy");
            SplitBySplice(layers, cols, "UUB", "uub_id", "Studnie");
            _layers = layers.OrderBy(l => Known.TryGetValue(l.Table, out var k) ? k.Order : 100).ThenByDescending(l => l.Visible).ThenBy(l => l.Title).ToList();
            _cols = cols;
        }
        finally { _lock.Release(); }
    }

    /// <summary>
    /// Słupy i studnie jako dwie warstwy: z mufami (widoczna) i bez muf (domyślnie ukryta).
    /// Mufa należy do obiektu, gdy jest do niego przypisana wprost albo leży w przypisanej do niego szafie.
    /// </summary>
    private static void SplitBySplice(List<Layer> layers, Dictionary<string, List<ColMeta>> cols, string table, string refCol, string title)
    {
        bool Has(string t, string c) => cols.TryGetValue(t, out var l) && l.Any(x => x.Name.Equals(c, StringComparison.OrdinalIgnoreCase));
        var i = layers.FindIndex(l => l.Table.Equals(table, StringComparison.OrdinalIgnoreCase) && l.Column == "location");
        if (i < 0 || !Has("FiberSplice", refCol)) return;
        var withSplice = $"id IN (SELECT {refCol} FROM FiberSplice WHERE {refCol} IS NOT NULL)";
        if (Has("FiberSplice", "cabinet_id") && Has("Cabinet", refCol))
            withSplice += $" OR id IN (SELECT c.{refCol} FROM Cabinet c JOIN FiberSplice f ON f.cabinet_id = c.id WHERE c.{refCol} IS NOT NULL)";
        var all = layers[i];
        layers[i] = all with { Title = title + " z mufami", Filter = $"({withSplice})" };
        layers.Insert(i + 1, all with { Key = all.Key + ".bez-muf", Title = title + " bez muf", Visible = false, Filter = $"NOT ({withSplice})" });
    }

    public async Task<List<Layer>> GetLayersAsync() { await EnsureSchemaAsync(); return _layers!; }

    /// <summary>Nazwa tabeli dokładnie jak w bazie albo null, gdy takiej nie ma.</summary>
    public async Task<string?> TableNameAsync(string table)
    {
        await EnsureSchemaAsync();
        return _cols!.Keys.FirstOrDefault(k => k.Equals(table, StringComparison.OrdinalIgnoreCase));
    }

    public async Task<bool> ExistsAsync(string table, int id)
    {
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand($"SELECT 1 FROM {Q(table)} WHERE id = @id", con);
        cmd.Parameters.AddWithValue("@id", id);
        return await cmd.ExecuteScalarAsync() != null;
    }

    private bool HasBuildingLabel => _cols!.TryGetValue("Building", out var c) && c.Any(x => x.Name == "label");

    /// <summary>Ile znaków mieści pole „Oznaczenie” budynku; null = bez ograniczenia.</summary>
    public async Task<int?> BuildingLabelMaxAsync()
    {
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand(@"SELECT CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = 'Building' AND COLUMN_NAME = 'label'", con);
        return await cmd.ExecuteScalarAsync() is int n and > 0 ? n : null;
    }

    /// <summary>
    /// Zmienia „Oznaczenie” budynku. To jedyny zapis do bazy NetStork w całej aplikacji.
    /// Zapisuje tylko wtedy, gdy w bazie wciąż jest wartość, którą widział użytkownik (<paramref name="previous"/>),
    /// i tylko gdy zmiana dotyczy dokładnie jednego wiersza.
    /// </summary>
    public async Task<SaveResult> SaveBuildingLabelAsync(int id, string previous, string label)
    {
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand(@"SET NOCOUNT ON; SET XACT_ABORT ON; SET LOCK_TIMEOUT 5000;
            DECLARE @n int;
            BEGIN TRAN;
            UPDATE dbo.Building SET [label] = NULLIF(@new, N'')
                WHERE id = @id AND ISNULL([label], N'') COLLATE Latin1_General_BIN2 = @old COLLATE Latin1_General_BIN2;
            SET @n = @@ROWCOUNT;
            IF @n = 1 COMMIT ELSE ROLLBACK;
            SELECT @n;", con);
        cmd.Parameters.AddWithValue("@id", id);
        cmd.Parameters.AddWithValue("@old", previous);
        cmd.Parameters.AddWithValue("@new", label);
        return (int)(await cmd.ExecuteScalarAsync())! switch
        {
            1 => SaveResult.Saved,
            0 => await ExistsAsync("Building", id) ? SaveResult.Conflict : SaveResult.NotFound,
            _ => SaveResult.NotUnique,
        };
    }

    // Wyrażenie SQL z czytelną nazwą obiektu.
    private string? DisplayExpr(string table)
    {
        if (table.Equals("Address", StringComparison.OrdinalIgnoreCase))
            return "CONCAT([city], ', ', [street])";
        var hasNum = _cols![table].Any(c => c.Name == "building_number");
        var d = DisplayCol(table);
        if (d == null) return null;
        if (hasNum && table is "Building") return $"CONCAT({Q(d)}, ' ', [building_number])";
        return $"CAST({Q(d)} AS nvarchar(400))";
    }

    private string? DisplayCol(string table) =>
        DisplayCols.FirstOrDefault(d => _cols![table].Any(c => c.Name.Equals(d, StringComparison.OrdinalIgnoreCase)));

    private string? GeoCol(string table) =>
        _cols!.TryGetValue(table, out var l)
            ? (l.FirstOrDefault(c => c.Type == "geography" && c.Name is "line" or "location")
               ?? l.FirstOrDefault(c => c.Type == "geography" && !c.Name.Contains("text")))?.Name
            : null;

    /// <summary>Do jakiej tabeli wskazuje kolumna *_id (np. fiber_splice_1_id -> FiberSplice, type_id w Pole -> PoleType).</summary>
    public string? ResolveRef(string table, string column)
    {
        if (!column.EndsWith("_id", StringComparison.OrdinalIgnoreCase) || column.Equals("task_id", StringComparison.OrdinalIgnoreCase)) return null;
        var b = column[..^3];
        b = System.Text.RegularExpressions.Regex.Replace(b, "_[12]$", "");
        foreach (var p in new[] { "start_", "end_", "trace_" })
            if (b.StartsWith(p)) { b = b[p.Length..]; break; }
        string? Find(string n) => _tableByLower!.TryGetValue(n.Replace("_", "").ToLowerInvariant(), out var t) ? t : null;
        return Find(table + b) ?? (Alias.TryGetValue(b, out var a) && _cols!.ContainsKey(a) ? a : null) ?? Find(b);
    }

    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    public async Task<JsonObject> GetFeaturesAsync(string layerKey, double w, double s, double e, double n, int limit)
    {
        await EnsureSchemaAsync();
        var layer = _layers!.FirstOrDefault(l => l.Key == layerKey) ?? throw new ArgumentException("Nieznana warstwa");
        var disp = DisplayExpr(layer.Table);
        // Prostokąt widoku jako wielokąt geography (kolejność wierzchołków przeciwna do wskazówek zegara).
        var bbox = string.Format(Inv, "POLYGON(({0} {1}, {2} {1}, {2} {3}, {0} {3}, {0} {1}))", w, s, e, n);
        var g = Q(layer.Column);
        var srid = await SridAsync(layer);
        var sql = $@"SELECT TOP (@lim) id, {disp ?? "NULL"}, {g}.STAsText()
                     FROM {Q(layer.Table)}
                     WHERE {g} IS NOT NULL AND {g}.STIntersects(geography::STGeomFromText(@bbox, {srid})) = 1{(layer.Filter != null ? " AND " + layer.Filter : "")}";
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand(sql, con) { CommandTimeout = 60 };
        cmd.Parameters.AddWithValue("@lim", limit);
        cmd.Parameters.AddWithValue("@bbox", bbox);
        var feats = new JsonArray();
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync())
        {
            var geom = Wkt.ToGeoJson(r.GetString(2));
            if (geom == null) continue;
            feats.Add(new JsonObject
            {
                ["type"] = "Feature",
                ["geometry"] = geom,
                ["properties"] = new JsonObject { ["t"] = layer.Table, ["id"] = r.GetInt32(0), ["label"] = r.IsDBNull(1) ? null : r.GetString(1) }
            });
        }
        return new JsonObject { ["type"] = "FeatureCollection", ["features"] = feats, ["truncated"] = feats.Count >= limit };
    }

    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _srid = new();
    private async Task<int> SridAsync(Layer l)
    {
        if (_srid.TryGetValue(l.Key, out var v)) return v;
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand($"SELECT TOP 1 {Q(l.Column)}.STSrid FROM {Q(l.Table)} WHERE {Q(l.Column)} IS NOT NULL", con);
        var r = await cmd.ExecuteScalarAsync();
        return _srid[l.Key] = r is int i ? i : 4326;
    }

    /// <summary>Geometria obiektu (lub, gdy jej nie ma, geometrie obiektów powiązanych, np. tras kabla).</summary>
    public async Task<JsonObject> GetGeometryAsync(string table, int id)
    {
        await EnsureSchemaAsync();
        if (!_cols!.ContainsKey(table)) throw new ArgumentException("Nieznana tabela");
        var feats = new JsonArray();
        await using var con = await OpenAsync();
        async Task AddGeo(string t, string where, object val)
        {
            var g = GeoCol(t);
            if (g == null) return;
            await using var cmd = new SqlCommand($"SELECT TOP 500 {Q(g)}.STAsText() FROM {Q(t)} WHERE {where} AND {Q(g)} IS NOT NULL", con);
            cmd.Parameters.AddWithValue("@v", val);
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync())
                if (Wkt.ToGeoJson(r.GetString(0)) is { } geo)
                    feats.Add(new JsonObject { ["type"] = "Feature", ["geometry"] = geo, ["properties"] = new JsonObject() });
        }
        await AddGeo(table, "id = @v", id);
        if (feats.Count == 0)
        {
            // np. kabel bez własnej linii: pokaż trasy, w których leży (Structure_Cable -> ur_id/ar_id)
            foreach (var (lt, col) in ReverseRefs(table))
            {
                var others = _cols[lt].Where(c => c.Name != col && ResolveRef(lt, c.Name) is { } rt && GeoCol(rt) != null).ToList();
                foreach (var o in others)
                {
                    var rt = ResolveRef(lt, o.Name)!;
                    await AddGeo(rt, $"id IN (SELECT {Q(o.Name)} FROM {Q(lt)} WHERE {Q(col)} = @v)", id);
                }
                if (feats.Count > 0) break;
            }
        }
        return new JsonObject { ["type"] = "FeatureCollection", ["features"] = feats };
    }

    private IEnumerable<(string Table, string Col)> ReverseRefs(string target)
    {
        foreach (var (t, list) in _cols!)
            foreach (var c in list)
                if (c.Type == "int" && ResolveRef(t, c.Name) is { } rt && rt.Equals(target, StringComparison.OrdinalIgnoreCase))
                    yield return (t, c.Name);
    }

    private async Task<string> LabelOfAsync(SqlConnection con, string table, int id, Dictionary<(string, int), string> cache)
    {
        if (cache.TryGetValue((table, id), out var s)) return s;
        var disp = DisplayExpr(table);
        string label = $"#{id}";
        if (disp != null)
        {
            await using var cmd = new SqlCommand($"SELECT {disp} FROM {Q(table)} WHERE id = @id", con);
            cmd.Parameters.AddWithValue("@id", id);
            var v = await cmd.ExecuteScalarAsync();
            if (v is string str && str.Length > 0) label = str;
        }
        return cache[(table, id)] = label;
    }

    private static readonly Dictionary<string, string> ColPl = new(StringComparer.OrdinalIgnoreCase)
    {
        ["label"] = "Etykieta", ["name"] = "Nazwa", ["value"] = "Wartość", ["number"] = "Numer", ["notes"] = "Uwagi",
        ["type_id"] = "Typ", ["kind_id"] = "Rodzaj", ["status_id"] = "Status", ["physical_status_id"] = "Stan fizyczny",
        ["owner_id"] = "Właściciel", ["leaseholder_id"] = "Dzierżawca", ["contractor_id"] = "Wykonawca",
        ["maintenance_provider_id"] = "Serwis", ["managing_company_id"] = "Zarządca", ["address_id"] = "Adres",
        ["building_number"] = "Nr budynku", ["install_length"] = "Długość instalacyjna [m]", ["optical_length"] = "Długość optyczna [m]",
        ["measured_length"] = "Długość zmierzona [m]", ["production_date"] = "Data budowy", ["warranty_date"] = "Gwarancja do",
        ["inspection_date"] = "Data przeglądu", ["lot_number"] = "Nr działki", ["ext_id"] = "ID zewnętrzne", ["accuracy_id"] = "Dokładność",
        ["material_id"] = "Materiał", ["use_id"] = "Przeznaczenie", ["protection_id"] = "Zabezpieczenie", ["lid_id"] = "Pokrywa",
        ["uub_id"] = "Studnia", ["pole_id"] = "Słup", ["cabinet_id"] = "Szafa", ["building_id"] = "Budynek", ["hub_id"] = "Węzeł",
        ["fiber_cable_id"] = "Kabel", ["fiber_splice_id"] = "Mufa", ["ur_id"] = "Trasa podziemna", ["ar_id"] = "Trasa napowietrzna",
        ["length"] = "Długość [m]", ["flats_number"] = "Liczba lokali", ["postal_code"] = "Kod pocztowy", ["floor"] = "Piętro",
        ["contract_number"] = "Nr umowy", ["serial_number"] = "Nr seryjny", ["description"] = "Opis", ["height"] = "Wysokość",
    };

    public string FieldName(string table, string col)
    {
        if (ColPl.TryGetValue(col, out var pl)) return pl;
        var m = System.Text.RegularExpressions.Regex.Match(col, "_([12])_id$");
        if (m.Success && ResolveRef(table, col) is { } rt)
            return (m.Groups[1].Value == "1" ? "Początek: " : "Koniec: ") + TitleOf(rt).ToLowerInvariant();
        if (ResolveRef(table, col) is { } t2 && Known.ContainsKey(t2)) return TitleOf(t2);
        return col;
    }

    public string RelatedTitle(string relTable, string via)
    {
        if (relTable.Equals("Structure_Cable", StringComparison.OrdinalIgnoreCase) || relTable.Equals("Pipe_Cable", StringComparison.OrdinalIgnoreCase))
            return via.Contains("cable") ? "Trasy, którymi biegnie kabel" : "Kable w tej trasie";
        var t = TitleOf(relTable);
        if (via.Contains("_1_")) return t + " – zaczynające się tutaj";
        if (via.Contains("_2_")) return t + " – kończące się tutaj";
        return t;
    }

    private static string ExtraPl(string c) => c switch
    {
        "slot_number" => "otwór", "subslot_number" => "podotwór", "segment_nr" => "odcinek", "fiber_number" => "włókno",
        "length" => "długość", _ => c
    };

    public static string TitleOf(string table) => Known.TryGetValue(table, out var k) ? k.Title : table;

    public async Task<ObjectCard?> GetObjectAsync(string table, int id)
    {
        await EnsureSchemaAsync();
        if (!_cols!.TryGetValue(table, out var cols)) return null;
        var cache = new Dictionary<(string, int), string>();
        var plain = cols.Where(c => c.Type is not ("geography" or "geometry")).ToList();
        var geo = GeoCol(table);
        var lenExpr = geo != null ? $", {Q(geo)}.STLength() AS __len" : "";
        await using var con = await OpenAsync();
        var fields = new List<Field>();
        var editable = table.Equals("Building", StringComparison.OrdinalIgnoreCase) && HasBuildingLabel;
        var editValue = "";
        await using (var cmd = new SqlCommand($"SELECT {string.Join(",", plain.Select(c => Q(c.Name)))}{lenExpr} FROM {Q(table)} WHERE id = @id", con))
        {
            cmd.Parameters.AddWithValue("@id", id);
            var raw = new List<(string, object?)>();
            await using (var r = await cmd.ExecuteReaderAsync())
            {
                if (!await r.ReadAsync()) return null;
                for (int i = 0; i < r.FieldCount; i++) raw.Add((r.GetName(i), r.IsDBNull(i) ? null : r.GetValue(i)));
            }
            foreach (var (name, v) in raw)
            {
                if (editable && name == "label") { editValue = v as string ?? ""; continue; }
                if (name is "id" or "fid" or "task_id" or "timestamp" || name.EndsWith("_attrs") || v == null) continue;
                if (name == "__len")
                {
                    var len = (double)v;
                    if (len > 0) fields.Add(new Field("długość z mapy [m]", len.ToString("0.0", Inv), null));
                    continue;
                }
                var rt = ResolveRef(table, name);
                if (rt != null && v is int rid)
                    fields.Add(new Field(FieldName(table, name), await LabelOfAsync(con, rt, rid, cache), new ObjRef(rt, rid, "")));
                else
                    fields.Add(new Field(FieldName(table, name), Format(v), null));
            }
        }

        // Obiekty, które wskazują na ten obiekt (np. kable w trasie, mufy w studni).
        var related = new List<RelatedGroup>();
        foreach (var (rt, col) in ReverseRefs(table).Where(x => !IgnoredRelated.Contains(x.Table)))
        {
            int count;
            await using (var cnt = new SqlCommand($"SELECT COUNT(*) FROM {Q(rt)} WHERE {Q(col)} = @id", con))
            {
                cnt.Parameters.AddWithValue("@id", id);
                count = (int)(await cnt.ExecuteScalarAsync())!;
            }
            if (count == 0) continue;
            var rcols = _cols[rt];
            var refCols = rcols.Where(c => c.Name != col && c.Type == "int" && ResolveRef(rt, c.Name) is { } x
                                           && !x.Equals("Company") && !x.EndsWith("Type") && !x.EndsWith("Status") && !x.EndsWith("Kind")).ToList();
            var extraCols = rcols.Where(c => c.Name is "slot_number" or "subslot_number" or "segment_nr" or "fiber_number" or "length" or "spec").ToList();
            var sel = string.Join(",", new[] { "id" }.Concat(refCols.Select(c => c.Name)).Concat(extraCols.Select(c => c.Name)).Select(Q));
            var rows = new List<RelatedRow>();
            await using (var cmd = new SqlCommand($"SELECT TOP 100 {sel} FROM {Q(rt)} WHERE {Q(col)} = @id ORDER BY id", con))
            {
                cmd.Parameters.AddWithValue("@id", id);
                var tmp = new List<object?[]>();
                await using (var r = await cmd.ExecuteReaderAsync())
                    while (await r.ReadAsync())
                    {
                        var vals = new object?[r.FieldCount];
                        for (int i = 0; i < r.FieldCount; i++) vals[i] = r.IsDBNull(i) ? null : r.GetValue(i);
                        tmp.Add(vals);
                    }
                foreach (var vals in tmp)
                {
                    var rid = (int)vals[0]!;
                    var others = new List<ObjRef>();
                    for (int i = 0; i < refCols.Count; i++)
                        if (vals[1 + i] is int oid)
                        {
                            var ot = ResolveRef(rt, refCols[i].Name)!;
                            others.Add(new ObjRef(ot, oid, await LabelOfAsync(con, ot, oid, cache)));
                        }
                    var extra = string.Join(", ", extraCols.Select((c, i) => (c, v: vals[1 + refCols.Count + i])).Where(x => x.v != null).Select(x => $"{ExtraPl(x.c.Name)} {Format(x.v)}"));
                    var selfLabel = DisplayCol(rt) is null or "fid" && others.Count > 0 ? "" : await LabelOfAsync(con, rt, rid, cache);
                    rows.Add(new RelatedRow(new ObjRef(rt, rid, selfLabel), others, extra));
                }
            }
            related.Add(new RelatedGroup(RelatedTitle(rt, col), col, count, rows));
        }
        var label = await LabelOfAsync(con, table, id, cache);
        return new ObjectCard(table, TitleOf(table), id, label, fields, related.OrderBy(g => g.Table.StartsWith("Kable") || g.Table.StartsWith("Trasy") ? 0 : 1).ThenBy(g => g.Table).ToList(), geo != null)
        { Edit = editable ? new EditableLabel(editValue, await BuildingLabelMaxAsync()) : null };
    }

    private static readonly HashSet<string> IgnoredRelated = new(StringComparer.OrdinalIgnoreCase)
    { "Project_Object", "Event_Object", "StructureSchema_Element", "CoaxialNetworkSchemaElement", "DeletedObject" };

    public static string Format(object? v) => v switch
    {
        null => "",
        DateTime dt => dt.TimeOfDay == TimeSpan.Zero ? dt.ToString("yyyy-MM-dd") : dt.ToString("yyyy-MM-dd HH:mm"),
        bool b => b ? "tak" : "nie",
        double d => d.ToString("0.###", Inv),
        float f => f.ToString("0.###", Inv),
        _ => v.ToString() ?? ""
    };

    public async Task<List<JsonObject>> SearchAsync(string q)
    {
        await EnsureSchemaAsync();
        var res = new List<JsonObject>();
        await using var con = await OpenAsync();
        // szukamy w tabelach z położeniem + w kablach bez linii
        var tables = _layers!.Select(l => l.Table).Distinct().ToList();
        foreach (var t in tables)
        {
            var disp = DisplayCol(t);
            if (disp == null || disp == "fid") continue;
            var g = GeoCol(t);
            await using var cmd = new SqlCommand(
                $"SELECT TOP 15 id, CAST({Q(disp)} AS nvarchar(200)), {(g != null ? $"{Q(g)}.EnvelopeCenter().Lat, {Q(g)}.EnvelopeCenter().Long" : "NULL, NULL")} " +
                $"FROM {Q(t)} WHERE {Q(disp)} LIKE @q ORDER BY {Q(disp)}", con);
            cmd.Parameters.AddWithValue("@q", "%" + q + "%");
            await using var r = await cmd.ExecuteReaderAsync();
            while (await r.ReadAsync())
                res.Add(new JsonObject
                {
                    ["t"] = t, ["title"] = TitleOf(t), ["id"] = r.GetInt32(0), ["label"] = r.IsDBNull(1) ? "" : r.GetString(1),
                    ["lat"] = r.IsDBNull(2) ? null : r.GetDouble(2), ["lng"] = r.IsDBNull(3) ? null : r.GetDouble(3)
                });
            if (res.Count > 100) break;
        }
        return res;
    }

    /// <summary>Budynki, które mają w polu „Oznaczenie” numer seryjny ONT.</summary>
    public async Task<List<OntBuilding>> GetOntBuildingsAsync()
    {
        await EnsureSchemaAsync();
        var res = new List<OntBuilding>();
        if (!_cols!.TryGetValue("Building", out var cols)) return res;
        bool Has(string c) => cols.Any(x => x.Name.Equals(c, StringComparison.OrdinalIgnoreCase));
        var geo = new[] { "location", "area" }.Where(Has).Select(c => $"b.{Q(c)}").ToList();
        if (geo.Count == 0 || !Has("label")) return res;
        var center = (geo.Count > 1 ? $"COALESCE({string.Join(", ", geo)})" : geo[0]) + ".EnvelopeCenter()";
        var address = Has("address_id") && _cols.ContainsKey("Address");
        var number = Has("building_number") ? "b.[building_number]" : "NULL";
        await using var con = await OpenAsync();
        await using var cmd = new SqlCommand($@"SELECT b.id, b.[label], {(address ? "a.[street], a.[city]" : "NULL, NULL")}, {number}, p.c.Lat, p.c.Long
            FROM Building b {(address ? "LEFT JOIN Address a ON a.id = b.address_id" : "")}
            CROSS APPLY (SELECT {center} AS c) p
            WHERE LEN(b.[label]) >= 12 AND p.c IS NOT NULL ORDER BY b.id", con);
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync())
        {
            var serials = GponClient.ParseSerials(r.GetString(1)).ToList();
            if (serials.Count == 0) continue;
            string S(int i) => r.IsDBNull(i) ? "" : r.GetValue(i).ToString()!.Trim();
            var place = string.Join(", ", new[] { $"{S(2)} {S(4)}".Trim(), S(3) }.Where(x => x.Length > 0));
            res.Add(new OntBuilding(r.GetInt32(0), place, r.GetDouble(5), r.GetDouble(6), serials));
        }
        return res;
    }

    /// <summary>Środek i zasięg sieci, żeby mapa otworzyła się we właściwym miejscu.</summary>
    public async Task<double[]?> GetExtentAsync()
    {
        await EnsureSchemaAsync();
        await using var con = await OpenAsync();
        double? s = null, w = null, n = null, e = null;
        foreach (var t in new[] { "UUB", "FiberSplice", "Pole", "Cabinet", "Building" })
        {
            var g = GeoCol(t);
            if (g == null) continue;
            await using var cmd = new SqlCommand(
                $"SELECT MIN({Q(g)}.EnvelopeCenter().Lat), MIN({Q(g)}.EnvelopeCenter().Long), MAX({Q(g)}.EnvelopeCenter().Lat), MAX({Q(g)}.EnvelopeCenter().Long) FROM {Q(t)} WHERE {Q(g)} IS NOT NULL", con)
            { CommandTimeout = 60 };
            await using var r = await cmd.ExecuteReaderAsync();
            if (await r.ReadAsync() && !r.IsDBNull(0))
            {
                s = Math.Min(s ?? 90, r.GetDouble(0)); w = Math.Min(w ?? 180, r.GetDouble(1));
                n = Math.Max(n ?? -90, r.GetDouble(2)); e = Math.Max(e ?? -180, r.GetDouble(3));
            }
        }
        return s == null ? null : [s.Value, w!.Value, n!.Value, e!.Value];
    }
}

/// <summary>Zamiana WKT z SQL Server (geography: "długość szerokość") na GeoJSON.</summary>
public static class Wkt
{
    public static JsonObject? ToGeoJson(string wkt)
    {
        try
        {
            var i = wkt.IndexOf('(');
            if (i < 0) return null; // np. "POINT EMPTY"
            var type = wkt[..i].Trim().ToUpperInvariant();
            var body = wkt[i..].Trim();
            return type switch
            {
                "POINT" => Geo("Point", Coord(body.Trim('(', ')'))),
                "LINESTRING" => Geo("LineString", Ring(body)),
                "POLYGON" => Geo("Polygon", Rings(body)),
                "MULTIPOINT" => Geo("MultiPoint", Ring(body.Replace("(", "").Replace(")", "").Insert(0, "(") + ")")),
                "MULTILINESTRING" => Geo("MultiLineString", Rings(body)),
                "MULTIPOLYGON" => Geo("MultiPolygon", Polys(body)),
                "GEOMETRYCOLLECTION" => null,
                _ => null
            };
        }
        catch { return null; }
    }

    private static JsonObject Geo(string type, JsonNode coords) => new() { ["type"] = type, ["coordinates"] = coords };

    private static JsonArray Coord(string s)
    {
        var p = s.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
        return [double.Parse(p[0], CultureInfo.InvariantCulture), double.Parse(p[1], CultureInfo.InvariantCulture)];
    }

    private static JsonArray Ring(string s)
    {
        var a = new JsonArray();
        foreach (var c in s.Trim().TrimStart('(').TrimEnd(')').Split(',')) a.Add(Coord(c));
        return a;
    }

    // "((a),(b))" -> lista pierścieni
    private static JsonArray Rings(string s)
    {
        var a = new JsonArray();
        var inner = s.Trim()[1..^1];
        foreach (var part in SplitTop(inner)) a.Add(Ring(part));
        return a;
    }

    private static JsonArray Polys(string s)
    {
        var a = new JsonArray();
        var inner = s.Trim()[1..^1];
        foreach (var part in SplitTop(inner)) a.Add(Rings(part));
        return a;
    }

    private static IEnumerable<string> SplitTop(string s)
    {
        int depth = 0, start = 0;
        for (int i = 0; i < s.Length; i++)
        {
            if (s[i] == '(') depth++;
            else if (s[i] == ')') depth--;
            else if (s[i] == ',' && depth == 0) { yield return s[start..i]; start = i + 1; }
        }
        yield return s[start..];
    }
}
