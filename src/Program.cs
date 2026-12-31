using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Data.SqlClient;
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
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddSingleton<PhotoStore>();
builder.Services.AddSingleton<GponClient>();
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
api.MapGet("/layers", async (MapRepo m, GponClient gpon) => Results.Ok(new { layers = await m.GetLayersAsync(), extent = await m.GetExtentAsync(), gpon = gpon.Enabled }));
api.MapGet("/features", async (MapRepo m, string layer, double w, double s, double e, double n) =>
{
    if (e - w > 1.0 || n - s > 1.0) return Results.Ok(new { type = "FeatureCollection", features = Array.Empty<object>(), tooLarge = true });
    return Results.Text((await m.GetFeaturesAsync(layer, w, s, e, n, 5000)).ToJsonString(), "application/json");
});
api.MapGet("/object", async (MapRepo m, string t, int id) =>
    await m.GetObjectAsync(t, id) is { } o ? Results.Ok(o) : Results.NotFound());
// PUT z JSON: takiego żądania obca strona nie wyśle w imieniu zalogowanej osoby.
api.MapPut("/building-label", async (HttpContext http, MapRepo m, ILogger<Program> log, int id, LabelChange c) =>
{
    var label = string.Concat((c.Label ?? "").Select(ch => char.IsControl(ch) ? ' ' : ch)).Trim();
    var previous = c.Previous ?? "";
    if (await m.BuildingLabelMaxAsync() is { } max && label.Length > max)
        return Results.Problem($"Oznaczenie jest za długie. Mieści się {max} znaków, a wpisano {label.Length}.", statusCode: 400);
    SaveResult result;
    try { result = await m.SaveBuildingLabelAsync(id, previous, label); }
    catch (SqlException ex) when (ex.Number is 229 or 230)
    {
        return Results.Problem("Konto bazy danych, którego używa ta strona, nie ma prawa zapisu oznaczeń budynków. Opis w README, punkt 2.", statusCode: 403);
    }
    catch (SqlException ex) when (ex.Number == 1222)
    {
        return Results.Problem("Ten budynek jest teraz zajęty przez inny program. Spróbuj za chwilę.", statusCode: 409);
    }
    if (result == SaveResult.Saved)
        log.LogInformation("Zmiana oznaczenia budynku {Id} przez {User}: \"{Old}\" -> \"{New}\"", id, http.User.Identity?.Name, previous, label);
    return result switch
    {
        SaveResult.Saved => Results.Ok(new { label }),
        SaveResult.NotFound => Results.Problem("Tego budynku nie ma już w bazie.", statusCode: 404),
        SaveResult.Conflict => Results.Problem("Ktoś w międzyczasie zmienił to oznaczenie. Otwórz kartę budynku ponownie.", statusCode: 409),
        _ => Results.Problem("W bazie jest kilka budynków o tym numerze, więc nic nie zapisano.", statusCode: 409),
    };
});
api.MapGet("/geometry", async (MapRepo m, string t, int id) =>
    Results.Text((await m.GetGeometryAsync(t, id)).ToJsonString(), "application/json"));
api.MapGet("/splice", async (SpliceRepo sr, int id) =>
    await sr.GetAsync(id) is { } s ? Results.Ok(s) : Results.NotFound());
api.MapGet("/photos", async (MapRepo m, PhotoStore ps, string t, int id) =>
    await m.TableNameAsync(t) is { } table ? Results.Ok(ps.List(table, id)) : Results.NotFound());
api.MapGet("/photo", async (HttpContext http, MapRepo m, PhotoStore ps, string t, int id, string name) =>
{
    if (await m.TableNameAsync(t) is not { } table || ps.Find(table, id, name) is not { } f) return Results.NotFound();
    http.Response.Headers.CacheControl = "private, max-age=86400";
    http.Response.Headers.XContentTypeOptions = "nosniff";
    return Results.File(f.Path, f.Type, enableRangeProcessing: true);
});
// Zdjęcie jako treść żądania z typem image/*: takiego żądania obca strona nie wyśle w imieniu zalogowanej osoby.
api.MapPost("/photos", async (HttpContext http, MapRepo m, PhotoStore ps, string t, int id) =>
{
    if (http.Request.ContentType?.StartsWith("image/", StringComparison.OrdinalIgnoreCase) != true) return Results.Problem("To nie jest zdjęcie.", statusCode: 415);
    if (http.Request.ContentLength is not (> 0 and <= PhotoStore.MaxBytes)) return Results.Problem("Zdjęcie jest za duże.", statusCode: 413);
    if (await m.TableNameAsync(t) is not { } table || !await m.ExistsAsync(table, id)) return Results.NotFound();
    if (!ps.List(table, id).Enabled) return Results.NotFound();
    var data = new byte[http.Request.ContentLength.Value];
    await http.Request.Body.ReadExactlyAsync(data, http.RequestAborted);
    return await ps.SaveAsync(table, id, http.User.Identity?.Name ?? "", data) is { } name
        ? Results.Ok(new { name }) : Results.Problem("To nie jest zdjęcie JPEG ani PNG.", statusCode: 415);
});
api.MapGet("/search", async (MapRepo m, string q) =>
    string.IsNullOrWhiteSpace(q) || q.Trim().Length < 2 ? Results.Ok(Array.Empty<object>()) : Results.Ok(await m.SearchAsync(q.Trim())));
// ONT z GPON Monitor przy budynkach, które mają w NetStork wpisany ich numer seryjny.
api.MapGet("/onts", async (MapRepo m, GponClient gpon) =>
{
    if (!gpon.Enabled) return Results.Ok(new { enabled = false });
    var snapshot = await gpon.GetAsync();
    var buildings = await m.GetOntBuildingsAsync();
    return Results.Ok(new
    {
        enabled = true, errors = snapshot.Errors, link = gpon.LinkUrl,
        buildings = buildings.Select(b => new
        {
            b.Id, b.Address, b.Lat, b.Lng,
            onts = b.Serials.Select(sn => new { sn, ont = snapshot.BySn.GetValueOrDefault(sn) }),
        }),
    });
});
api.MapGet("/ont", async (GponClient gpon, string sn) =>
    await gpon.GetDetailsAsync(sn) is { } d ? Results.Ok(d) : Results.NotFound());
app.Run();

record LabelChange(string? Previous, string? Label);
