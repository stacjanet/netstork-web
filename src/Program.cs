using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.HttpOverrides;
using NetstorkWeb.Data;

var builder = WebApplication.CreateBuilder(args);

// Konfiguracja serwera trzymana poza katalogiem programu, żeby aktualizacje jej nie ruszały.
builder.Configuration.AddJsonFile("/etc/netstork-web/appsettings.json", optional: true, reloadOnChange: true);

// Klucze logowania na dysku: po restarcie usługi użytkownicy nie muszą logować się ponownie.
var keysDir = Directory.Exists("/var/lib/netstork-web") ? "/var/lib/netstork-web/keys" : Path.Combine(AppContext.BaseDirectory, "keys");
try
{
    Directory.CreateDirectory(keysDir);
    var probe = Path.Combine(keysDir, ".probe");
    File.WriteAllText(probe, "ok"); File.Delete(probe); // sprawdzenie prawa zapisu
    builder.Services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(keysDir)).SetApplicationName("NetstorkWeb");
}
catch (Exception) { /* brak uprawnień – zostają klucze w pamięci */ }

builder.Services.AddSingleton<Db>();
builder.Services.AddSingleton<MapRepo>();
builder.Services.AddSingleton<SpliceRepo>();
builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme)
    .AddCookie(o =>
    {
        o.LoginPath = "/Login";
        o.ExpireTimeSpan = TimeSpan.FromHours(12);
        o.SlidingExpiration = true;
        o.Events.OnRedirectToLogin = ctx =>
        {
            if (ctx.Request.Path.StartsWithSegments("/api")) ctx.Response.StatusCode = 401;
            else ctx.Response.Redirect(ctx.RedirectUri);
            return Task.CompletedTask;
        };
    });
builder.Services.AddAuthorization();
builder.Services.AddRazorPages(o =>
{
    o.Conventions.AuthorizeFolder("/");
    o.Conventions.AllowAnonymousToPage("/Login");
    o.Conventions.AllowAnonymousToPage("/Error");
});

var app = builder.Build();

// Aplikacja stoi za nginx (HTTPS), więc ufamy nagłówkom X-Forwarded-* od localhost.
app.UseForwardedHeaders(new ForwardedHeadersOptions
{
    ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto
});

if (!app.Environment.IsDevelopment())
    app.UseExceptionHandler("/Error");

app.UseStaticFiles();
app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();
app.MapRazorPages();

// API mapy (tylko dla zalogowanych)
var api = app.MapGroup("/api").RequireAuthorization();
api.AddEndpointFilter(async (ctx, next) =>
{
    try { return await next(ctx); }
    catch (Exception ex)
    {
        ctx.HttpContext.RequestServices.GetRequiredService<ILogger<Program>>().LogError(ex, "Błąd API");
        return Results.Problem(ex.Message, statusCode: 500);
    }
});
api.MapGet("/layers", async (MapRepo m) => Results.Ok(new { layers = await m.GetLayersAsync(), extent = await m.GetExtentAsync() }));
api.MapGet("/features", async (MapRepo m, string layer, double w, double s, double e, double n) =>
{
    if (e - w > 1.0 || n - s > 1.0) return Results.Ok(new { type = "FeatureCollection", features = Array.Empty<object>(), tooLarge = true });
    return Results.Text((await m.GetFeaturesAsync(layer, w, s, e, n, 5000)).ToJsonString(), "application/json");
});
api.MapGet("/object", async (MapRepo m, string t, int id) =>
    await m.GetObjectAsync(t, id) is { } o ? Results.Ok(o) : Results.NotFound());
api.MapGet("/geometry", async (MapRepo m, string t, int id) =>
    Results.Text((await m.GetGeometryAsync(t, id)).ToJsonString(), "application/json"));
api.MapGet("/splice", async (SpliceRepo sr, int id) =>
    await sr.GetAsync(id) is { } s ? Results.Ok(s) : Results.NotFound());
api.MapGet("/search", async (MapRepo m, string q) =>
    string.IsNullOrWhiteSpace(q) || q.Trim().Length < 2 ? Results.Ok(Array.Empty<object>()) : Results.Ok(await m.SearchAsync(q.Trim())));
app.Run();
