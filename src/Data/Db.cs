using System.Data;
using System.Data.Common;
using Microsoft.Data.SqlClient;
using Npgsql;

namespace NetstorkWeb.Data;

public record TableInfo(string Schema, string Name, long? Rows);
public record ColumnInfo(string Name, string Type, bool Nullable);
public record RowPage(List<string> Columns, List<object?[]> Rows, long Total);

/// <summary>
/// Dostęp do bazy tylko do odczytu. Nazwy tabel i kolumn są zawsze sprawdzane
/// z listą z INFORMATION_SCHEMA, wartości szukane idą jako parametry.
/// </summary>
public class Db
{
    private readonly string _cs;
    public string Provider { get; }
    private bool Pg => Provider == "PostgreSQL";

    public Db(IConfiguration cfg)
    {
        Provider = cfg["Database:Provider"] ?? "SqlServer";
        _cs = cfg.GetConnectionString("Netstork")
              ?? throw new InvalidOperationException("Brak ConnectionStrings:Netstork w konfiguracji.");
    }

    private DbConnection Create() => Pg ? new NpgsqlConnection(_cs) : new SqlConnection(_cs);

    private string Q(string ident) => Pg
        ? "\"" + ident.Replace("\"", "\"\"") + "\""
        : "[" + ident.Replace("]", "]]") + "]";

    public async Task<List<TableInfo>> GetTablesAsync()
    {
        var sql = Pg
            ? @"SELECT n.nspname, c.relname, c.reltuples::bigint
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind IN ('r','v','m','p') AND n.nspname NOT IN ('pg_catalog','information_schema')
                  AND n.nspname NOT LIKE 'pg_toast%'
                ORDER BY 1,2"
            : @"SELECT s.name, o.name,
                  (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0,1))
                FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
                WHERE o.type IN ('U','V') AND o.is_ms_shipped = 0
                ORDER BY 1,2";
        var list = new List<TableInfo>();
        await using var con = Create();
        await con.OpenAsync();
        await using var cmd = con.CreateCommand();
        cmd.CommandText = sql;
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync())
            list.Add(new TableInfo(r.GetString(0), r.GetString(1),
                r.IsDBNull(2) ? null : Convert.ToInt64(r.GetValue(2))));
        return list;
    }

    public async Task<List<ColumnInfo>> GetColumnsAsync(string schema, string table)
    {
        var list = new List<ColumnInfo>();
        await using var con = Create();
        await con.OpenAsync();
        await using var cmd = con.CreateCommand();
        cmd.CommandText = @"SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
                            WHERE TABLE_SCHEMA = @s AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION";
        Add(cmd, "@s", schema);
        Add(cmd, "@t", table);
        await using var r = await cmd.ExecuteReaderAsync();
        while (await r.ReadAsync())
            list.Add(new ColumnInfo(r.GetString(0), r.GetString(1), r.GetString(2) == "YES"));
        return list;
    }

    private static readonly HashSet<string> TextTypes = new(StringComparer.OrdinalIgnoreCase)
    { "char","varchar","nchar","nvarchar","text","ntext","character varying","character","citext" };

    public async Task<RowPage?> GetRowsAsync(string schema, string table, string? search,
        string? sort, bool desc, int page, int pageSize)
    {
        var cols = await GetColumnsAsync(schema, table);
        if (cols.Count == 0) return null; // nieznana tabela

        var from = $"{Q(schema)}.{Q(table)}";
        var where = "";
        var hasSearch = !string.IsNullOrWhiteSpace(search);
        if (hasSearch)
        {
            // szukanie we wszystkich kolumnach tekstowych + rzutowanie liczb na tekst
            var parts = cols.Select(c => TextTypes.Contains(c.Type)
                ? (Pg ? $"{Q(c.Name)} ILIKE @q" : $"{Q(c.Name)} LIKE @q")
                : (Pg ? $"CAST({Q(c.Name)} AS text) ILIKE @q" : $"CONVERT(nvarchar(4000), {Q(c.Name)}) LIKE @q"))
                .Where((_, i) => IsSearchable(cols[i].Type));
            var list = parts.ToList();
            where = list.Count > 0 ? " WHERE " + string.Join(" OR ", list) : " WHERE 1=0";
        }

        var sortCol = cols.FirstOrDefault(c => c.Name == sort)?.Name ?? cols.FirstOrDefault(c => IsSortable(c.Type))?.Name;
        var order = sortCol != null
            ? $" ORDER BY {Q(sortCol)}{(desc ? " DESC" : "")}"
            : (Pg ? "" : " ORDER BY (SELECT NULL)");
        var offset = Math.Max(0, page - 1) * pageSize;
        var paging = Pg
            ? $" LIMIT {pageSize} OFFSET {offset}"
            : $" OFFSET {offset} ROWS FETCH NEXT {pageSize} ROWS ONLY";

        await using var con = Create();
        await con.OpenAsync();

        long total;
        await using (var cnt = con.CreateCommand())
        {
            cnt.CommandText = $"SELECT COUNT(*) FROM {from}{where}";
            if (hasSearch) Add(cnt, "@q", "%" + search!.Trim() + "%");
            cnt.CommandTimeout = 60;
            total = Convert.ToInt64(await cnt.ExecuteScalarAsync());
        }

        await using var cmd = con.CreateCommand();
        cmd.CommandText = $"SELECT * FROM {from}{where}{order}{paging}";
        cmd.CommandTimeout = 60;
        if (hasSearch) Add(cmd, "@q", "%" + search!.Trim() + "%");
        await using var r = await cmd.ExecuteReaderAsync();
        var names = Enumerable.Range(0, r.FieldCount).Select(r.GetName).ToList();
        var rows = new List<object?[]>();
        while (await r.ReadAsync())
        {
            var vals = new object?[r.FieldCount];
            for (int i = 0; i < r.FieldCount; i++)
            {
                object? v;
                try { v = r.IsDBNull(i) ? null : r.GetValue(i); }
                catch { v = "(geometria – zobacz na mapie)"; }
                vals[i] = v;
            }
            rows.Add(vals);
        }
        return new RowPage(names, rows, total);
    }

    private static bool IsSearchable(string type) =>
        !new[] { "image", "varbinary", "binary", "bytea", "geometry", "geography", "hierarchyid", "xml", "timestamp", "rowversion", "sql_variant", "USER-DEFINED" }
            .Contains(type, StringComparer.OrdinalIgnoreCase);

    private static bool IsSortable(string type) =>
        IsSearchable(type) && !new[] { "text", "ntext" }.Contains(type, StringComparer.OrdinalIgnoreCase);

    private static void Add(DbCommand cmd, string name, object value)
    {
        var p = cmd.CreateParameter();
        p.ParameterName = name;
        p.Value = value;
        cmd.Parameters.Add(p);
    }
}
