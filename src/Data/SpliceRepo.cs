using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;

namespace NetstorkWeb.Data;

public record FiberInfo(int N, int? Tube, string? TubeColor, string? Color, string? Name = null);
public record SpliceBlock(string Key, string Table, int Id, string Label, string Kind, string Side, string Info, List<FiberInfo> Fibers);
public record FiberEnd(string Key, int N);
public record SpliceLink(FiberEnd A, FiberEnd B, string Kind, int ConnId);
public record ColorInfo(string Name, string Pl, string Hex, bool Dashed);
public record SpliceSchema(int Id, string Label, List<SpliceBlock> Blocks, List<SpliceLink> Links, Dictionary<string, ColorInfo> Colors, List<string> Warnings);

/// <summary>
/// Spawy w mufie NetStork. Tabela Connection łączy dwa końce (kabel/splitter/…) w mufie,
/// a kolumna spec opisuje włókna: lista po przecinku, np. "0-14|0-14,15w15" (numeracja od 0).
/// "|" = przelot (włókno nie cięte), "w" = spaw, "p" = patchcord.
/// </summary>
public class SpliceRepo(IConfiguration cfg)
{
    private readonly string _cs = cfg.GetConnectionString("Netstork")!;

    private static readonly (string Table, string[] Side1, string[] Side2)[] Ends =
    [
        ("FiberCable", ["fiber_cable_1_id"], ["fiber_cable_2_id"]),
        ("Splitter", ["splitter_1_id"], ["splitter_2_id"]),
        ("WDM", ["wdm_1_id"], ["wdm_2_id"]),
        ("PatchPanel", ["patch_panel_1_id"], ["patch_panel_2_id"]),
        ("Device", ["device_1_id"], ["device_2_id"]),
        ("Card", ["card_1_id"], ["card_2_id"]),
        ("OLTCard", ["olt_card_id"], []),
        ("ODFShelf", ["odf_shelf_id"], ["odf_shelf_2_id"]),
        ("OpticalNode", ["optical_node_id"], []),
    ];

    // element spec: "37|in", "0-14|0-14", "46w2", "0|1"
    private static readonly Regex Item = new(@"^\s*(\w+?)(?:-(\d+))?\s*([|wWpP])\s*(\w+?)(?:-(\d+))?\s*$");

    public static List<(string A, string B, string Sep)> ParseSpec(string? spec, List<string> warn)
    {
        var res = new List<(string, string, string)>();
        if (string.IsNullOrWhiteSpace(spec)) return res;
        foreach (var part in spec.Split(',', StringSplitOptions.RemoveEmptyEntries))
        {
            var m = Item.Match(part);
            if (!m.Success) { warn.Add($"Nie rozumiem zapisu „{part}”"); continue; }
            var sep = m.Groups[3].Value.ToLowerInvariant();
            string a = m.Groups[1].Value, b = m.Groups[4].Value;
            if (int.TryParse(a, out var a1) && int.TryParse(b, out var b1) && (m.Groups[2].Success || m.Groups[5].Success))
            {
                int a2 = m.Groups[2].Success ? int.Parse(m.Groups[2].Value) : a1;
                int b2 = m.Groups[5].Success ? int.Parse(m.Groups[5].Value) : b1;
                if (a2 - a1 != b2 - b1) warn.Add($"Różna długość zakresów w „{part}”");
                for (int i = 0; i <= Math.Min(a2 - a1, b2 - b1); i++) res.Add(((a1 + i).ToString(), (b1 + i).ToString(), sep));
            }
            else res.Add((a, b, sep));
        }
        return res;
    }

    public async Task<SpliceSchema?> GetAsync(int spliceId)
    {
        await using var con = new SqlConnection(_cs);
        await con.OpenAsync();
        var warn = new List<string>();

        string? label;
        await using (var c = new SqlCommand("SELECT label FROM FiberSplice WHERE id=@id", con))
        {
            c.Parameters.AddWithValue("@id", spliceId);
            var v = await c.ExecuteScalarAsync();
            if (v == null) return null;
            label = v as string;
        }

        // 1. połączenia w mufie
        var conns = new List<Dictionary<string, object?>>();
        // połączenia zapisane przy mufie oraz przy splitterach/WDM/patchpanelach, które leżą w tej mufie
        const string inSplice = @"
            fiber_splice_id=@id
            OR splitter_1_id IN (SELECT id FROM Splitter WHERE fiber_splice_id=@id) OR splitter_2_id IN (SELECT id FROM Splitter WHERE fiber_splice_id=@id)
            OR wdm_1_id IN (SELECT id FROM WDM WHERE fiber_splice_id=@id) OR wdm_2_id IN (SELECT id FROM WDM WHERE fiber_splice_id=@id)
            OR patch_panel_1_id IN (SELECT id FROM PatchPanel WHERE fiber_splice_id=@id) OR patch_panel_2_id IN (SELECT id FROM PatchPanel WHERE fiber_splice_id=@id)";
        await using (var c = new SqlCommand($"SELECT * FROM Connection WHERE {inSplice} ORDER BY id", con))
        {
            c.Parameters.AddWithValue("@id", spliceId);
            await using var r = await c.ExecuteReaderAsync();
            while (await r.ReadAsync())
            {
                var d = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < r.FieldCount; i++) d[r.GetName(i)] = r.IsDBNull(i) ? null : r.GetValue(i);
                conns.Add(d);
            }
        }
        var rangeSpecs = new Dictionary<int, List<string>>();
        await using (var c = new SqlCommand($"SELECT r.connection_id, r.spec FROM ConnectionRange r WHERE r.connection_id IN (SELECT id FROM Connection WHERE {inSplice})", con))
        {
            c.Parameters.AddWithValue("@id", spliceId);
            await using var r = await c.ExecuteReaderAsync();
            while (await r.ReadAsync())
                if (!r.IsDBNull(1))
                {
                    var cid = r.GetInt32(0);
                    if (!rangeSpecs.TryGetValue(cid, out var l)) rangeSpecs[cid] = l = [];
                    l.Add(r.GetString(1));
                }
        }

        // 2. końce połączeń + kable kończące/zaczynające się w mufie
        var blocks = new Dictionary<string, (string Table, int Id, string Side)>();
        await using (var c = new SqlCommand("SELECT id, CASE WHEN fiber_splice_2_id=@id THEN 'L' ELSE 'R' END FROM FiberCable WHERE fiber_splice_1_id=@id OR fiber_splice_2_id=@id", con))
        {
            c.Parameters.AddWithValue("@id", spliceId);
            await using var r = await c.ExecuteReaderAsync();
            while (await r.ReadAsync()) blocks[$"FiberCable:{r.GetInt32(0)}"] = ("FiberCable", r.GetInt32(0), r.GetString(1));
        }
        foreach (var t in new[] { "Splitter", "WDM" })
        {
            await using var c = new SqlCommand($"SELECT id FROM [{t}] WHERE fiber_splice_id=@id", con);
            c.Parameters.AddWithValue("@id", spliceId);
            await using var r = await c.ExecuteReaderAsync();
            while (await r.ReadAsync()) blocks[$"{t}:{r.GetInt32(0)}"] = (t, r.GetInt32(0), "M");
        }
        var links = new List<SpliceLink>();
        var usedPorts = new Dictionary<string, SortedSet<int>>();
        // nazwy portów splitterów/WDM: wejścia (in_port_spec) i wyjścia (out_port_spec)
        var portNames = new Dictionary<string, List<string>>();
        async Task<List<string>> PortsOf(string table, int id)
        {
            var key = $"{table}:{id}";
            if (portNames.TryGetValue(key, out var l)) return l;
            l = [];
            if (table is "Splitter" or "WDM")
            {
                await using var c = new SqlCommand($"SELECT t.in_port_spec, t.out_port_spec FROM [{table}] x JOIN [{table}Type] t ON t.id=x.type_id WHERE x.id=@id", con);
                c.Parameters.AddWithValue("@id", id);
                try
                {
                    await using var r = await c.ExecuteReaderAsync();
                    if (await r.ReadAsync())
                        for (int i = 0; i < 2; i++)
                            if (!r.IsDBNull(i)) l.AddRange(r.GetString(i).Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
                }
                catch { }
            }
            return portNames[key] = l;
        }
        foreach (var cn in conns)
        {
            // końce połączenia: najpierw kable (1, 2), potem pozostałe – w tej kolejności zapisany jest spec
            var ends = new List<(string Table, int Id)>();
            foreach (var (t, s1, _) in Ends.Take(1)) foreach (var col in s1) if (cn.TryGetValue(col, out var v) && v is int id) ends.Add((t, id));
            foreach (var (t, _, s2) in Ends.Take(1)) foreach (var col in s2) if (cn.TryGetValue(col, out var v) && v is int id) ends.Add((t, id));
            foreach (var (t, s1, s2) in Ends.Skip(1)) foreach (var col in s1.Concat(s2)) if (cn.TryGetValue(col, out var v) && v is int id) ends.Add((t, id));
            var cid = (int)cn["id"]!;
            if (ends.Count < 2) { warn.Add($"Połączenie #{cid}: nie znalazłem obu końców"); continue; }
            (string Table, int Id)? e1 = ends[0], e2 = ends[1];
            string k1 = $"{e1.Value.Table}:{e1.Value.Id}", k2 = $"{e2.Value.Table}:{e2.Value.Id}";
            if (!blocks.ContainsKey(k1)) blocks[k1] = (e1.Value.Table, e1.Value.Id, e1.Value.Table == "FiberCable" ? "L" : "M");
            if (!blocks.ContainsKey(k2)) blocks[k2] = (e2.Value.Table, e2.Value.Id, e2.Value.Table == "FiberCable" ? "R" : "M");
            var specs = new List<string?> { cn.GetValueOrDefault("spec") as string };
            if (rangeSpecs.TryGetValue(cid, out var rs)) specs.AddRange(rs);
            foreach (var s in specs)
                foreach (var (ta, tb, sep) in ParseSpec(s, warn))
                {
                    async Task<int?> Idx((string Table, int Id) e, string tok)
                    {
                        if (e.Table == "FiberCable") return int.TryParse(tok, out var n) ? n : null;
                        var names = await PortsOf(e.Table, e.Id);
                        var i = names.IndexOf(tok);
                        if (i < 0) { names.Add(tok); i = names.Count - 1; }
                        return i;
                    }
                    var ia = await Idx(e1.Value, ta);
                    var ib = await Idx(e2.Value, tb);
                    if (ia == null || ib == null) { warn.Add($"Połączenie #{cid}: nie rozumiem „{ta}{sep}{tb}”"); continue; }
                    int a = ia.Value, b = ib.Value;
                    var bothCables = e1.Value.Table == "FiberCable" && e2.Value.Table == "FiberCable";
                    var kind = sep switch { "w" => "spaw", "p" => "patchcord", "|" => bothCables ? "przelot" : "połączenie", _ => sep };
                    links.Add(new SpliceLink(new FiberEnd(k1, a), new FiberEnd(k2, b), kind, cid));
                    (usedPorts.TryGetValue(k1, out var u1) ? u1 : usedPorts[k1] = []).Add(a);
                    (usedPorts.TryGetValue(k2, out var u2) ? u2 : usedPorts[k2] = []).Add(b);
                }
        }

        // 3. kolory
        var colors = new Dictionary<string, ColorInfo>(StringComparer.OrdinalIgnoreCase);
        await using (var c = new SqlCommand("SELECT name, name_pl, value FROM FiberColor", con))
        await using (var r = await c.ExecuteReaderAsync())
            while (await r.ReadAsync())
            {
                var name = r.GetString(0);
                var argb = r.IsDBNull(2) ? 0L : Convert.ToInt64(r.GetValue(2));
                colors[name] = new ColorInfo(name, r.IsDBNull(1) ? name : r.GetString(1).Trim(), $"#{argb & 0xFFFFFF:x6}", name.StartsWith("Dashed"));
            }

        // 4. opis bloków i włókna kabli
        var result = new List<SpliceBlock>();
        foreach (var (key, b) in blocks)
        {
            string lbl = $"#{b.Id}", info = "";
            var fibers = new List<FiberInfo>();
            if (b.Table == "FiberCable")
            {
                int? typeId = null;
                await using (var c = new SqlCommand(@"SELECT fc.label, fc.type_id, t.name, t.strands_count FROM FiberCable fc
                    LEFT JOIN FiberCableType t ON t.id = fc.type_id WHERE fc.id=@id", con))
                {
                    c.Parameters.AddWithValue("@id", b.Id);
                    await using var r = await c.ExecuteReaderAsync();
                    if (await r.ReadAsync())
                    {
                        lbl = r.IsDBNull(0) ? lbl : r.GetString(0);
                        typeId = r.IsDBNull(1) ? null : r.GetInt32(1);
                        info = (r.IsDBNull(2) ? "" : r.GetString(2)) + (r.IsDBNull(3) ? "" : $" · {r.GetInt32(3)}J");
                    }
                }
                if (typeId != null)
                {
                    await using var c = new SqlCommand(@"SELECT f.number, b.number, b.color, f.color FROM BundleType b
                        JOIN FiberType f ON f.bundle_type_id = b.id WHERE b.fc_type_id=@t ORDER BY f.number", con);
                    c.Parameters.AddWithValue("@t", typeId);
                    await using var r = await c.ExecuteReaderAsync();
                    while (await r.ReadAsync())
                        fibers.Add(new FiberInfo(r.GetInt32(0), r.IsDBNull(1) ? null : r.GetInt32(1),
                            r.IsDBNull(2) ? null : r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3)));
                }
                // włókna użyte w spawach, a nieopisane w typie kabla – same numery
                if (usedPorts.TryGetValue(key, out var up))
                {
                    var known = fibers.Select(f => f.N).ToHashSet();
                    var missing = up.Where(n => !known.Contains(n)).ToList();
                    if (missing.Count > 0)
                    {
                        if (fibers.Count > 0) warn.Add($"Kabel {lbl}: włókna {string.Join(", ", missing.Select(n => n + 1))} nie występują w opisie typu kabla");
                        fibers = fibers.Concat(missing.Select(n => new FiberInfo(n, null, null, null))).OrderBy(f => f.N).ToList();
                    }
                }
            }
            else
            {
                await using (var c = new SqlCommand($"SELECT CAST(label AS nvarchar(200)) FROM [{b.Table}] WHERE id=@id", con))
                {
                    c.Parameters.AddWithValue("@id", b.Id);
                    try { if (await c.ExecuteScalarAsync() is string s && s.Length > 0) lbl = s; } catch { }
                }
                string? typeName = null;
                if (b.Table is "Splitter" or "WDM")
                {
                    await using var c = new SqlCommand($"SELECT t.[type] FROM [{b.Table}] x JOIN [{b.Table}Type] t ON t.id = x.type_id WHERE x.id=@id", con);
                    c.Parameters.AddWithValue("@id", b.Id);
                    try { typeName = await c.ExecuteScalarAsync() as string; } catch { }
                }
                info = MapRepo.TitleOf(b.Table) switch { var t when t == b.Table => b.Table switch
                {
                    "Splitter" => "Splitter", "WDM" => "WDM", "PatchPanel" => "Patchpanel", "Device" => "Urządzenie",
                    "Card" => "Karta", "OLTCard" => "Karta OLT", "ODFShelf" => "Półka ODF", _ => b.Table
                }, var t => t };
                if (typeName != null) { info = $"{info} #{b.Id}"; if (lbl.StartsWith('#')) lbl = typeName; }
                var names = await PortsOf(b.Table, b.Id);
                var shown = new SortedSet<int>(Enumerable.Range(0, names.Count));
                if (usedPorts.TryGetValue(key, out var up)) shown.UnionWith(up);
                fibers = shown.Select(n => new FiberInfo(n, null, null, null, n < names.Count ? names[n] : (n + 1).ToString())).ToList();
            }
            result.Add(new SpliceBlock(key, b.Table, b.Id, lbl, b.Table == "FiberCable" ? "cable" : "other", b.Side, info.Trim(' ', '·'), fibers));
        }

        // kolejność: kable po lewej, potem po prawej
        result = result.OrderBy(x => x.Side).ThenBy(x => x.Label).ToList();
        return new SpliceSchema(spliceId, label ?? $"#{spliceId}", result, links, colors, warn.Distinct().ToList());
    }
}
