// GET /api/webcams: public webcams around Copenhagen from Windy Webcams API v3.
// The key lives in the Cloudflare secret WINDY_API_KEY and never reaches the browser.
// Windy image URLs carry short-lived tokens, so the response is cached briefly.
const CENTER = "55.68,12.57";
const RADIUS_KM = 80; // ~78 public webcams: Zealand and both sides of the Øresund

export async function onRequest({ env }) {
  if (!env.WINDY_API_KEY) return json({ error: "WINDY_API_KEY is not configured" }, 0, 503);
  const webcams = [];
  try {
    for (let offset = 0; offset < 200; offset += 50) {
      const url = `https://api.windy.com/webcams/api/v3/webcams?nearby=${CENTER},${RADIUS_KM}&limit=50&offset=${offset}&include=location,images,player,urls`;
      const r = await fetch(url, { headers: { "x-windy-api-key": env.WINDY_API_KEY } });
      if (!r.ok) {
        if (offset === 0) throw new Error(`Windy HTTP ${r.status}`);
        break;
      }
      const d = await r.json();
      const list = d.webcams || [];
      for (const w of list) {
        const loc = w.location || {};
        const img = w.images?.current || w.images?.daylight || {};
        const image = img.preview || img.thumbnail || null;
        if (typeof loc.latitude !== "number" || typeof loc.longitude !== "number" || !image) continue;
        if (w.status && w.status !== "active") continue;
        webcams.push({
          id: String(w.webcamId ?? w.id),
          title: w.title || "Webcam",
          city: loc.city || "",
          lat: +loc.latitude.toFixed(5),
          lon: +loc.longitude.toFixed(5),
          image,
          updated: w.lastUpdatedOn || null,
          player: w.player?.day || w.player?.live || null,
          detail: w.urls?.detail || null,
        });
      }
      if (list.length < 50) break;
    }
    return json({ source: "Windy Webcams", fetched: new Date().toISOString(), count: webcams.length, webcams }, 240);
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
