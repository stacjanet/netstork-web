using Microsoft.AspNetCore.Mvc.RazorPages;
using NetstorkWeb.Data;

namespace NetstorkWeb.Pages;

public class TablesModel(Db db) : PageModel
{
    public List<TableInfo> Tables { get; private set; } = [];
    public string? Filter { get; private set; }
    public bool HideEmpty { get; private set; }
    public string? Error { get; private set; }

    public async Task OnGetAsync(string? f, bool hideEmpty = true)
    {
        Filter = f; HideEmpty = hideEmpty;
        try
        {
            var all = await db.GetTablesAsync();
            Tables = all.Where(t => (string.IsNullOrWhiteSpace(f) || t.Name.Contains(f, StringComparison.OrdinalIgnoreCase))
                                    && (!hideEmpty || t.Rows is null or > 0)).ToList();
        }
        catch (Exception ex) { Error = ex.Message; }
    }
}
