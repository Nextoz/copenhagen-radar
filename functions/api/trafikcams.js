// GET /api/trafikcams: Trafikverket (Swedish Transport Administration) road cameras on
// the Øresund side, visible from Copenhagen. The key lives in the Cloudflare secret
// TRAFIKVERKET_API_KEY. Trafikverket takes the key inside the XML request body.
const BOX = { w: 12.4, e: 13.7, s: 55.3, n: 56.25 };
const API = "https://api.trafikinfo.trafikverket.se/v2/data.json";

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));

async function query(key, filter) {
  const body = `<REQUEST><LOGIN authenticationkey="${esc(key)}"/><QUERY objecttype="Camera" schemaversion="1" limit="3000"><FILTER>${filter}</FILTER></QUERY></REQUEST>`;
  const r = await fetch(API, { method: "POST", headers: { "content-type": "text/xml" }, body });
  const d = await r.json().catch(() => ({}));
  const err = d?.RESPONSE?.RESULT?.[0]?.ERROR;
  if (!r.ok || err) throw new Error(`Trafikverket ${r.status}${err ? ": " + (err.MESSAGE || JSON.stringify(err)) : ""}`);
  return d?.RESPONSE?.RESULT?.[0]?.Camera || [];
}

export async function onRequest({ env }) {
  const key = env.TRAFIKVERKET_API_KEY;
  if (!key) return json({ error: "TRAFIKVERKET_API_KEY is not configured" }, 0, 503);
  try {
    // Skåne is county 12; fall back to all active cameras if that filter is rejected.
    let cams;
    try { cams = await query(key, `<AND><EQ name="Active" value="true"/><EQ name="CountyNo" value="12"/></AND>`); }
    catch { cams = await query(key, `<EQ name="Active" value="true"/>`); }
    const out = [];
    for (const c of cams) {
      const m = /POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)/.exec(c?.Geometry?.WGS84 || "");
      if (!m || !c.PhotoUrl) continue;
      const lon = +m[1], lat = +m[2];
      if (lon < BOX.w || lon > BOX.e || lat < BOX.s || lat > BOX.n) continue;
      out.push({
        id: String(c.Id), title: c.Name || "Road camera", desc: c.Description || "",
        lat: +lat.toFixed(5), lon: +lon.toFixed(5),
        image: c.PhotoUrl, updated: c.PhotoTime || null,
      });
    }
    return json({ source: "Trafikverket", fetched: new Date().toISOString(), count: out.length, cameras: out }, 300);
  } catch (e) {
    return json({ error: String(e.message || e) }, 0, 502);
  }
}

function json(body, maxAge, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": `public, max-age=${maxAge}` },
  });
}
