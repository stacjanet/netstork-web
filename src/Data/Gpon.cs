using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;

namespace NetstorkWeb.Data;

/// <summary>ONT z listy GPON Monitor. Nazwy pól jak w jego API (/api/olts/{id}/onts).</summary>
public record Ont(long IfIndex, string Fsp, int OntId, string? Sn, string? Description, string Status,
    string? LastDownCause, string? LastDownTime, double? RxPower, string? RxLevel)
{
    public string OltId { get; init; } = "";
    public string OltName { get; init; } = "";
}

/// <summary>Karta ONT z GPON Monitor (/api/olts/{id}/onts/{ifIndex}/{ontId}), tylko używane pola.</summary>
public record OntDetails(string? Sn, string? Vendor, string? Model, string Status, string? LastUpTime, string? LastDownTime,
    string? LastDownCause, double? RxPower, double? OltRxPower, string? RxLevel, string? OltRxLevel, int? DistanceM);

public record OntSnapshot(IReadOnlyDictionary<string, Ont> BySn, List<string> Errors, DateTimeOffset At);

/// <summary>
/// Odczyt ONT z aplikacji GPON Monitor (tylko GET). Wynik jest wspólny dla wszystkich użytkowników
/// i pobierany tylko wtedy, gdy ktoś ma włączoną warstwę ONT.
/// </summary>
public partial class GponClient
{
    private record Olt(string Id, string Name);
    private record OntList(List<Ont> Items);

    private readonly HttpClient? _http;
    private readonly ILogger<GponClient> _log;
    private readonly TimeProvider _time;
    private readonly TimeSpan _maxAge;
    private readonly object _gate = new();
    private readonly Dictionary<string, List<Ont>> _lastGood = []; // OLT -> ostatnia udana lista
    private List<Olt> _olts = [];
    private OntSnapshot? _snapshot;
    private Task<OntSnapshot>? _refresh;

    public GponClient(IConfiguration cfg, ILogger<GponClient> log, TimeProvider time)
    {
        _log = log;
        _time = time;
        var c = cfg.GetSection("Gpon");
        _maxAge = TimeSpan.FromSeconds(Math.Max(15, c.GetValue("RefreshSeconds", 60)));
        if (c["Url"] is not { Length: > 0 } url) return;

        var handler = new HttpClientHandler();
        if (c.GetValue("AllowInvalidCertificate", false))
            handler.ServerCertificateCustomValidationCallback = HttpClientHandler.DangerousAcceptAnyServerCertificateValidator;
        // Pierwsza lista z dużego OLT powstaje na żywo przez SNMP, więc może to potrwać.
        _http = new HttpClient(handler) { BaseAddress = new Uri(url.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(90) };
        if (c["User"] is { Length: > 0 } user)
            _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Basic",
                Convert.ToBase64String(Encoding.UTF8.GetBytes($"{user}:{c["Password"]}")));
        // Adres z serwera nie zawsze działa w przeglądarce (np. 127.0.0.1), stąd osobne ustawienie odnośnika.
        LinkUrl = c["LinkUrl"] is { Length: > 0 } link ? link.TrimEnd('/') : _http.BaseAddress.IsLoopback ? null : url.TrimEnd('/');
    }

    public bool Enabled => _http != null;
    public string? LinkUrl { get; }

    /// <summary>Ostatni odczyt. Gdy jest stary, w tle rusza nowy, a mapa nie czeka.</summary>
    public Task<OntSnapshot> GetAsync()
    {
        lock (_gate)
        {
            if (_snapshot != null && _time.GetUtcNow() - _snapshot.At < _maxAge) return Task.FromResult(_snapshot);
            if (_refresh is null or { IsCompleted: true }) _refresh = Task.Run(RefreshAsync);
            return _snapshot != null ? Task.FromResult(_snapshot) : _refresh;
        }
    }

    private async Task<OntSnapshot> RefreshAsync()
    {
        var errors = new List<string>();
        try { _olts = await _http!.GetFromJsonAsync<List<Olt>>("api/olts") ?? []; }
        catch (Exception ex)
        {
            _log.LogWarning("GPON Monitor nie odpowiada: {Msg}", ex.Message);
            errors.Add("GPON Monitor nie odpowiada");
        }
        if (errors.Count == 0)
            await Task.WhenAll(_olts.Select(async olt =>
            {
                try
                {
                    var list = await _http!.GetFromJsonAsync<OntList>($"api/olts/{Uri.EscapeDataString(olt.Id)}/onts");
                    lock (_lastGood) _lastGood[olt.Id] = (list?.Items ?? []).Select(o => o with { OltId = olt.Id, OltName = olt.Name }).ToList();
                }
                catch (Exception ex)
                {
                    _log.LogWarning("Brak listy ONT z {Olt}: {Msg}", olt.Name, ex.Message);
                    lock (errors) errors.Add($"Brak odczytu z {olt.Name}");
                }
            }));

        var bySn = new Dictionary<string, Ont>();
        foreach (var ont in _olts.SelectMany(o => _lastGood.GetValueOrDefault(o.Id) ?? []))
        {
            if (ParseSerials(ont.Sn).FirstOrDefault() is not { } sn) continue;
            // Ten sam ONT może zostać na starym porcie po przełączeniu: ważny jest ten, który działa.
            if (!bySn.TryGetValue(sn, out var other) || other.Status != "online") bySn[sn] = ont;
        }
        var s = new OntSnapshot(bySn, errors, _time.GetUtcNow());
        lock (_gate) _snapshot = s;
        return s;
    }

    public async Task<OntDetails?> GetDetailsAsync(string sn)
    {
        if (!Enabled || !(await GetAsync()).BySn.TryGetValue(sn, out var o)) return null;
        var d = await _http!.GetFromJsonAsync<OntDetails>($"api/olts/{Uri.EscapeDataString(o.OltId)}/onts/{o.IfIndex}/{o.OntId}");
        // Lista może być sprzed chwili, a pod tym numerem może już być inny ONT.
        return d != null && ParseSerials(d.Sn).FirstOrDefault() == sn ? d : null;
    }

    /// <summary>
    /// Numery seryjne ONT z dowolnego tekstu, w jednej postaci: HWTCFF83D1B8.
    /// Rozumie zapis szesnastkowy (48575443FF83D1B8) i skrócony (HWTCFF83D1B8), także kilka w jednym polu.
    /// </summary>
    public static IEnumerable<string> ParseSerials(string? text) =>
        SerialRegex().Matches(text ?? "").Select(m =>
        {
            var v = m.Value.ToUpperInvariant();
            if (v.Length == 12) return v;
            var vendor = Convert.FromHexString(v[..8]);
            return vendor.All(b => char.IsAsciiLetterOrDigit((char)b)) ? Encoding.ASCII.GetString(vendor).ToUpperInvariant() + v[8..] : v;
        }).Distinct();

    [GeneratedRegex("(?<![0-9A-Z])(?:[0-9A-F]{16}|[A-Z]{4}[0-9A-F]{8})(?![0-9A-Z])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SerialRegex();
}
