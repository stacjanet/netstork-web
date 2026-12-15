using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;
using NetstorkWeb.Data;

namespace NetstorkWeb.Pages;

public class TableModel(Db db, IConfiguration cfg) : PageModel
{
    [FromQuery(Name = "s")] public string Schema { get; set; } = "";
    [FromQuery(Name = "t")] public string Name { get; set; } = "";
    [FromQuery(Name = "q")] public string? Search { get; set; }
    [FromQuery(Name = "o")] public string? Sort { get; set; }
    [FromQuery(Name = "d")] public bool Desc { get; set; }
    [FromQuery(Name = "p")] public int PageNo { get; set; } = 1;

    public RowPage? Data { get; private set; }
    public List<ColumnInfo> Columns { get; private set; } = [];
    public int PageSize { get; private set; }
    public int Pages => Data == null ? 1 : (int)Math.Max(1, (Data.Total + PageSize - 1) / PageSize);
    public string? Error { get; private set; }

    public async Task<IActionResult> OnGetAsync()
    {
        PageSize = cfg.GetValue("PageSize", 50);
        if (PageNo < 1) PageNo = 1;
        try
        {
            Columns = await db.GetColumnsAsync(Schema, Name);
            if (Columns.Count == 0) return NotFound();
            Data = await db.GetRowsAsync(Schema, Name, Search, Sort, Desc, PageNo, PageSize);
        }
        catch (Exception ex) { Error = ex.Message; }
        return Page();
    }

    public object Route(int? page = null, string? sort = null, bool? desc = null) => new
    {
        s = Schema, t = Name, q = Search,
        o = sort ?? Sort, d = desc ?? Desc, p = page ?? 1
    };

    public static string Show(object? v) => v switch
    {
        null => "",
        DateTime dt => dt.TimeOfDay == TimeSpan.Zero ? dt.ToString("yyyy-MM-dd") : dt.ToString("yyyy-MM-dd HH:mm:ss"),
        byte[] b => $"(binarne, {b.Length} B)",
        bool x => x ? "tak" : "nie",
        _ => v.ToString() is { Length: > 300 } s ? s[..300] + "…" : v.ToString() ?? ""
    };
}
