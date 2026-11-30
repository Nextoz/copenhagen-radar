/* Copenhagen Radar: a live map of the city.
 * Every source below is public and keyless. Browser-callable sources are
 * fetched live; flights come from a snapshot written by a GitHub
 * Action (data/*.json) because that API does not send CORS headers.
 * Code does the joins and arithmetic; nothing is invented. */
"use strict";

const CPH = [12.568, 55.683];
const TZ = "Europe/Copenhagen";
const BBOX = { s: 55.58, w: 12.42, n: 55.76, e: 12.70 };
const STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
const KK = "https://wfs-kbhkort.kk.dk/k101/ows?service=WFS&version=1.0.0&request=GetFeature&outputFormat=json&SRSNAME=EPSG:4326";
const DMI = "https://opendataapi.dmi.dk/v2";

/* ---------- small helpers ---------- */
const $ = (id) => document.getElementById(id);
const fmtTime = (d) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ }).format(d);
const fmtDay = (d) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: TZ }).format(d);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ago = (d) => { const m = Math.round((Date.now() - d) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
const toRad = (x) => (x * Math.PI) / 180;
function distKm(a, b) {
  const R = 6371, dLat = toRad(b[1] - a[1]), dLon = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function lineDistKm(pt, coords) { return Math.min(...coords.map((c) => distKm(pt, c))); }
function centroid(geom) {
  if (!geom) return null;
  const pts = [];
  const walk = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(walk));
  walk(geom.coordinates);
  if (!pts.length) return null;
  if (geom.type === "LineString" || geom.type === "MultiLineString") return pts[Math.floor(pts.length / 2)];
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}
function flatCoords(geom) { const pts = []; const walk = (c) => (typeof c[0] === "number" ? pts.push(c) : c.forEach(walk)); walk(geom.coordinates); return pts; }
const fc = (features) => ({ type: "FeatureCollection", features });
const pointF = (lon, lat, props) => ({ type: "Feature", geometry: { type: "Point", coordinates: [lon, lat] }, properties: props });

async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/* ---------- source registry (shown in the connectors panel) ---------- */
const SOURCES = {};
function source(key, label, detail) { SOURCES[key] = { label, detail, status: "loading", note: "", at: null }; renderSources(); }
function ok(key, note, at = new Date()) { Object.assign(SOURCES[key], { status: "ok", note, at }); renderSources(); }
function fail(key, err) { Object.assign(SOURCES[key], { status: "err", note: String(err.message || err) }); renderSources(); console.warn(key, err); }
function renderSources() {
  const list = Object.values(SOURCES);
  const okN = list.filter((s) => s.status === "ok").length, errN = list.filter((s) => s.status === "err").length;
  $("sources-dots").innerHTML = `<i class="${errN ? "err" : okN === list.length ? "ok" : ""}"></i>${okN}/${list.length} live`;
  $("sources-list").innerHTML = list.map((s) => `
    <li><span class="st ${s.status}"></span>
      <span>${esc(s.label)}<small>${esc(s.detail)}${s.note ? " · " + esc(s.note) : ""}</small></span>
      <span class="t">${s.at ? fmtTime(s.at) : s.status === "loading" ? "…" : "–"}</span></li>`).join("");
}

/* ---------- state ---------- */
const S = {
  weather: null, // Open-Meteo forecast at the centre
  air: null, // grid of air-quality points
  radarFrames: [], radarHost: "",
  stations: [], waterTemps: [], marine: null,
  baths: [], events: [], notices: [], flights: null,
  co2: null, prices: [], co2prog: [], lightning: [],
  timeIndex: 0, steps: [],
};

/* ---------- map ---------- */
const map = new maplibregl.Map({
  container: "map", style: STYLE, center: CPH, zoom: 12.3, minZoom: 9, maxZoom: 18,
  attributionControl: { compact: true, customAttribution: 'Webcams <a href="https://www.windy.com/webcams" target="_blank" rel="noopener">Windy.com</a> · Road cameras Trafikverket · Pylon cameras Øresundsbron · Weathercams Webcam Galore' },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), "bottom-right");

// Everything is on from the first load (owner's choice, 28 Nov 2026: as much data as possible from the start).
const LAYERS = [
  { id: "picks", label: "Picks", color: "#7ee7a8", on: true },
  { id: "happening", label: "Happening", color: "#f2b33d", on: true },
  { id: "rain", label: "Rain", color: "#5aa9ff", on: true },
  { id: "air", label: "Air", color: "#4fd1b5", on: true },
  { id: "water", label: "Water", color: "#1f6fd1", on: true },
  { id: "weather", label: "Stations", color: "#e8eef3", on: true },
  { id: "flights", label: "Flights", color: "#ff9f6b", on: true },
  { id: "cameras", label: "Cameras", color: "#ff5fa2", on: true },
  { id: "places", label: "Places", color: "#9fb7ff", on: true },
  { id: "roadworks", label: "Roadworks", color: "#ff6b5a", on: true },
  { id: "toilets", label: "Toilets", color: "#b9c4cf", on: true },
  { id: "discover", label: "Discover", color: "#cdb8ff", on: true },
  { id: "lens", label: "◎ Lens", color: "#ffffff", on: false },
];
const layerOn = Object.fromEntries(LAYERS.map((l) => [l.id, l.on]));
const glLayers = {}; // layer id -> [maplibre layer ids]
const htmlMarkers = {}; // layer id -> [Marker]

function renderChips() {
  $("chips").innerHTML = LAYERS.map((l) => `<button class="chip" data-id="${l.id}" aria-pressed="${layerOn[l.id]}" style="--c:${l.color}"><span class="sw"></span>${l.label}</button>`).join("");
}
$("chips").addEventListener("click", (e) => {
  const b = e.target.closest(".chip"); if (!b) return;
  const id = b.dataset.id; layerOn[id] = !layerOn[id]; b.setAttribute("aria-pressed", layerOn[id]);
  applyVisibility(id);
  if (layerOn[id] && LAZY[id]) LAZY[id]();
});
function applyVisibility(id) {
  if (id === "lens") return toggleLens(layerOn.lens);
  (glLayers[id] || []).forEach((lid) => map.getLayer(lid) && map.setLayoutProperty(lid, "visibility", layerOn[id] ? "visible" : "none"));
  (htmlMarkers[id] || []).forEach((m) => (m.getElement().style.display = layerOn[id] && markerInTime(m) ? "" : "none"));
}
function setGeo(srcId, data) { const s = map.getSource(srcId); if (s) s.setData(data); else map.addSource(srcId, { type: "geojson", data }); }
function addGL(group, layer, before) { if (!map.getLayer(layer.id)) map.addLayer({ ...layer, layout: { ...(layer.layout || {}), visibility: layerOn[group] ? "visible" : "none" } }, before); (glLayers[group] ||= []).includes(layer.id) || glLayers[group].push(layer.id); }
function clearMarkers(group) { (htmlMarkers[group] || []).forEach((m) => m.remove()); htmlMarkers[group] = []; }
function addMarker(group, lngLat, html, cls, popupHtml) {
  const el = document.createElement("div"); el.className = "pin " + cls; el.innerHTML = html;
  const m = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat(lngLat);
  if (popupHtml) m.setPopup(new maplibregl.Popup({ offset: 14, maxWidth: "290px" }).setHTML(popupHtml));
  m.addTo(map); if (!layerOn[group]) el.style.display = "none";
  (htmlMarkers[group] ||= []).push(m); return m;
}
const popupLayers = [];
function popupOnClick(layerId, html) {
  map.on("click", layerId, (e) => {
    // With every layer on, one tap can hit several layers; only the topmost one opens a popup.
    const hits = map.queryRenderedFeatures(e.point, { layers: popupLayers.filter((id) => map.getLayer(id)) });
    if (hits.length && hits[0].layer.id !== layerId) return;
    const f = e.features[0];
    new maplibregl.Popup({ offset: 8, maxWidth: "290px" }).setLngLat(e.lngLat).setHTML(html(f.properties, f)).addTo(map);
  });
  popupLayers.push(layerId);
  map.on("mouseenter", layerId, () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", layerId, () => (map.getCanvas().style.cursor = ""));
}
const srcLine = (s) => `<div class="popup-src">${esc(s)}</div>`;

/* "For you": real context around a point, joined from the other live layers. */
function forYou(lngLat, coords, selfName) {
  const d = (ll) => (coords ? lineDistKm(ll, coords) : distKm(lngLat, ll));
  const lines = [];
  const happenings = [
    ...S.events.filter((e) => e.c && e.arrangementnavn !== selfName).map((e) => ({ key: e.arrangementnavn, name: e.arrangementnavn, ll: e.c, when: "" })),
    ...S.notices.filter((n) => n.haendelsestype !== "Vejarbejde").map((n) => ({ key: n.haendelsestype + "|" + n.starttidspunkt + "|" + n.stedfaestelse, name: n.haendelsestype === "Demonstration" ? "Demonstration" : "Street event", ll: centroid(n.geom), when: ` ${fmtDay(new Date(n.starttidspunkt))} ${fmtTime(new Date(n.starttidspunkt))}` })),
    ...picksTonight().map((e) => ({ key: e.id, name: e.title, ll: [e.lon, e.lat], when: ` today ${fmtTime(evStart(e))}` })),
  ].filter((h) => h.ll && h.key !== selfName).map((h) => ({ ...h, d: d(h.ll) })).sort((a, b) => a.d - b.d);
  if (happenings[0] && happenings[0].d <= 0.8) lines.push(`${esc(happenings[0].name)}${esc(happenings[0].when)} is ${Math.round(happenings[0].d * 1000)} m away`);
  return lines.length ? `<div class="for-you">✦ ${lines.join(" · ")}.</div>` : "";
}

/* ---------- loaders ---------- */
async function loadWeather() {
  source("weather", "Forecast", "Open-Meteo (DMI HARMONIE + ECMWF)");
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${CPH[1]}&longitude=${CPH[0]}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_gusts_10m&hourly=temperature_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code,cloud_cover&minutely_15=precipitation&daily=sunrise,sunset&forecast_days=7&past_hours=3&timeformat=unixtime&wind_speed_unit=ms&timezone=GMT`;
    S.weather = await getJSON(u);
    ok("weather", `${S.weather.current.temperature_2m}°C now`);
  } catch (e) {
    try { // Open-Meteo rate-limits per IP: try the cached server copy, then the snapshot.
      S.weather = await fallbackJSON("meteo?kind=weather", "weather");
      ok("weather", `cached copy ${ago(new Date(S.weather.fetched))} (live call: ${e.message})`, new Date(S.weather.fetched));
    } catch { fail("weather", e); }
  }
}

const AIR_GRID = (() => { const pts = []; for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) pts.push([BBOX.w + (j + 0.5) * (BBOX.e - BBOX.w) / 6, BBOX.s + (i + 0.5) * (BBOX.n - BBOX.s) / 6]); return pts; })();
async function loadAir() {
  source("air", "Air quality", "Open-Meteo / CAMS Europe, 36-point grid");
  try {
    const lat = AIR_GRID.map((p) => p[1].toFixed(3)).join(","), lon = AIR_GRID.map((p) => p[0].toFixed(3)).join(",");
    let d;
    try { d = await getJSON(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&hourly=european_aqi,pm2_5,nitrogen_dioxide&forecast_days=2&past_days=1&timeformat=unixtime&timezone=GMT`); }
    catch { d = (await fallbackJSON("meteo?kind=air", "air")).points; } // rate-limited: cached server copy, then snapshot
    S.air = (Array.isArray(d) ? d : [d]).map((r, i) => ({ lon: AIR_GRID[i][0], lat: AIR_GRID[i][1], h: r.hourly }));
    drawAir();
    const now = airAt(Date.now() / 1000);
    ok("air", `AQI ${Math.min(...now.map((p) => p.aqi))}–${Math.max(...now.map((p) => p.aqi))}`);
  } catch (e) { fail("air", e); }
}
/* Index of the hour containing t; clamps to the last hour past the end (findIndex returns -1 there). */
function hourIndex(times, t) { const i = times.findIndex((x) => x > t); return i === -1 ? times.length - 1 : Math.max(0, i - 1); }
const airCovers = (t) => Boolean(S.air?.[0]?.h.time.length) && t <= S.air[0].h.time.at(-1) + 3600;
function airAt(t) {
  return S.air.map((p) => {
    const k = hourIndex(p.h.time, t);
    return { lon: p.lon, lat: p.lat, aqi: p.h.european_aqi[k] ?? 0, pm25: p.h.pm2_5[k], no2: p.h.nitrogen_dioxide[k] };
  });
}
function drawAir(t = currentT()) {
  if (!S.air) return;
  if (!airCovers(t)) { setGeo("air", fc([])); return; } // the air forecast runs 2 days; show nothing rather than a stale value
  const data = fc(airAt(t).map((p) => pointF(p.lon, p.lat, p)));
  setGeo("air", data);
  const color = ["interpolate", ["linear"], ["get", "aqi"], 0, "#2bd4a4", 20, "#4fd1b5", 40, "#f2d33d", 60, "#f2913d", 80, "#ff5a5a", 100, "#b04ad6"];
  addGL("air", { id: "air-glow", type: "circle", source: "air", paint: { "circle-color": color, "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 9, 30, 12, 110, 14, 420], "circle-blur": 1, "circle-opacity": 0.42 } }, firstSymbol());
  if (lensReady) lensSetData("air", lensAir(t));
}

async function loadRadar() {
  source("radar", "Rain radar", "RainViewer composite, last 2 h");
  try {
    const d = await getJSON("https://api.rainviewer.com/public/weather-maps.json");
    S.radarHost = d.host; S.radarFrames = d.radar.past;
    S.radarFrames.forEach((f, i) => {
      const id = "radar-" + i;
      map.addSource(id, { type: "raster", tiles: [`${d.host}${f.path}/256/{z}/{x}/{y}/4/1_1.png`], tileSize: 256, maxzoom: 7, attribution: "Radar © RainViewer" });
      addGL("rain", { id, type: "raster", source: id, paint: { "raster-opacity": 0, "raster-opacity-transition": { duration: 0 }, "raster-fade-duration": 0 } }, firstSymbol());
    });
    ok("radar", `${S.radarFrames.length} frames`, new Date(S.radarFrames.at(-1).time * 1000));
  } catch (e) { fail("radar", e); }
}

async function loadStations() {
  source("dmi", "Weather stations", "DMI metObs, latest hour");
  try {
    const [obs, wind, meta] = await Promise.all([
      getJSON(`${DMI}/metObs/collections/observation/items?parameterId=temp_dry&bbox=11.9,55.3,13.0,56.1&period=latest-hour&limit=500`),
      getJSON(`${DMI}/metObs/collections/observation/items?parameterId=wind_speed&bbox=11.9,55.3,13.0,56.1&period=latest-hour&limit=500`),
      getJSON(`${DMI}/metObs/collections/station/items?bbox=11.9,55.3,13.0,56.1&status=Active&limit=300`),
    ]);
    const names = {}; meta.features.forEach((f) => (names[f.properties.stationId] = f.properties.name));
    const latest = (fcol) => { const m = {}; fcol.features.forEach((f) => { const p = f.properties; if (!m[p.stationId] || p.observed > m[p.stationId].properties.observed) m[p.stationId] = f; }); return m; };
    const t = latest(obs), w = latest(wind);
    S.stations = Object.values(t).map((f) => ({ id: f.properties.stationId, name: names[f.properties.stationId] || f.properties.stationId, temp: f.properties.value, wind: w[f.properties.stationId]?.properties.value, observed: new Date(f.properties.observed), lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
    clearMarkers("weather");
    S.stations.forEach((s) => addMarker("weather", [s.lon, s.lat], `${s.temp.toFixed(1)}°`, "temp",
      `<div class="popup-title">${esc(s.name)}</div><div class="popup-sub">DMI station ${esc(s.id)}</div>
       <div style="margin-top:6px">${s.temp.toFixed(1)} °C${s.wind != null ? ` · wind ${s.wind.toFixed(1)} m/s` : ""}</div>${srcLine("DMI Open Data · observed " + fmtTime(s.observed))}`));
    ok("dmi", `${S.stations.length} stations`, S.stations.length ? new Date(Math.max(...S.stations.map((s) => s.observed))) : new Date());
    if (lensMap) lensSetData("heat", stationHeat());
  } catch (e) { fail("dmi", e); }
}
function normalise(rows, key) {
  const vals = rows.map((r) => r[key]).filter((v) => v != null), lo = Math.min(...vals), hi = Math.max(...vals);
  return { lo, hi, rows: rows.map((r) => ({ ...r, v: hi > lo ? (r[key] - lo) / (hi - lo) : 0.5 })) };
}
const LEGEND = {};
function stationHeat() { const n = normalise(S.stations, "temp"); LEGEND.heat = `${n.lo.toFixed(1)}° → ${n.hi.toFixed(1)}° across ${S.stations.length} DMI stations`; updateLegend(); return fc(n.rows.map((s) => pointF(s.lon, s.lat, { v: s.v }))); }
function lensAir(t) { const n = normalise(airAt(t), "no2"); LEGEND.air = `NO₂ ${n.lo.toFixed(0)} → ${n.hi.toFixed(0)} µg/m³ (CAMS model grid)`; updateLegend(); return fc(n.rows.map((p) => pointF(p.lon, p.lat, { v: p.v }))); }
function updateLegend() { const el = document.getElementById("lens-legend"); if (el) el.textContent = lensMode === "rain" ? "Rain radar, bright palette" : LEGEND[lensMode] || ""; }

async function loadWater() {
  source("baths", "Harbour baths", "Copenhagen Municipality (kk.dk WFS)");
  source("seatemp", "Water temperature", "DMI oceanObs harbour gauges");
  source("marine", "Sea state", "Open-Meteo Marine (Øresund)");
  const [baths, ocean, oceanMeta, marine] = await Promise.allSettled([
    getJSON(`${KK}&typeName=k101:badesteder`),
    getJSON(`${DMI}/oceanObs/collections/observation/items?parameterId=tw&bbox=12.3,55.5,12.9,55.95&period=latest-day&limit=2000`),
    getJSON(`${DMI}/oceanObs/collections/station/items?bbox=12.3,55.5,12.9,55.95&limit=100`),
    getJSON("https://marine-api.open-meteo.com/v1/marine?latitude=55.70&longitude=12.66&current=wave_height,sea_surface_temperature&timeformat=unixtime&timezone=GMT"),
  ]);
  if (ocean.status === "fulfilled") {
    const names = {}; if (oceanMeta.status === "fulfilled") oceanMeta.value.features.forEach((f) => (names[f.properties.stationId] = f.properties.name));
    const m = {}; ocean.value.features.forEach((f) => { const p = f.properties; if (!m[p.stationId] || p.observed > m[p.stationId].observed) m[p.stationId] = { ...p, coords: f.geometry.coordinates }; });
    S.waterTemps = Object.values(m).map((p) => ({ id: p.stationId, name: names[p.stationId] || p.stationId, temp: p.value, observed: new Date(p.observed), lon: p.coords[0], lat: p.coords[1] }));
    ok("seatemp", `${S.waterTemps.length} gauges`, new Date(Math.max(...S.waterTemps.map((w) => w.observed))));
  } else fail("seatemp", ocean.reason);
  if (marine.status === "fulfilled") { S.marine = marine.value.current; ok("marine", `waves ${S.marine.wave_height} m`); }
  else {
    try { const m = await fallbackJSON("meteo?kind=marine", "marine"); S.marine = m.current; ok("marine", `waves ${S.marine.wave_height} m · snapshot ${ago(new Date(m.fetched))}`, new Date(m.fetched)); }
    catch { fail("marine", marine.reason); }
  }
  if (baths.status === "fulfilled") {
    S.baths = baths.value.features.map((f) => ({ name: f.properties.navn, type: f.properties.type, addr: `${f.properties.adresse}, ${f.properties.postnr} ${f.properties.postdistr}`, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }));
    setGeo("baths", fc(S.baths.map((b) => { const w = nearestWater([b.lon, b.lat]); return pointF(b.lon, b.lat, { ...b, wt: w ? w.temp.toFixed(1) : "", wn: w?.name || "", wd: w ? w.d.toFixed(1) : "", wo: w ? fmtTime(w.observed) : "" }); })));
    addGL("water", { id: "baths", type: "circle", source: "baths", paint: { "circle-color": "#3d8bff", "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3.5, 15, 8], "circle-stroke-color": "#cfe3ff", "circle-stroke-width": 1.5 } });
    addGL("water", { id: "baths-label", type: "symbol", source: "baths", minzoom: 13, layout: { "text-field": ["concat", "≈ ", ["get", "wt"], "°  ", ["get", "name"]], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top", "text-max-width": 9, "text-optional": true }, paint: { "text-color": "#8fbfff", "text-halo-color": "#0b1117", "text-halo-width": 1.6 } });
    popupOnClick("baths", (b) => `<div class="popup-title">🏊 ${esc(b.name)}</div><div class="popup-sub">${esc(b.type)} · ${esc(b.addr)}</div>
      ${b.wt ? `<div style="margin-top:6px">Water ${b.wt} °C at DMI gauge “${esc(b.wn)}”, ${b.wd} km away</div>` : ""}
      ${S.marine ? `<div>Øresund: waves ${S.marine.wave_height} m, sea ${S.marine.sea_surface_temperature} °C</div>` : ""}
      ${forYou([+b.lon, +b.lat])}${srcLine("kk.dk badesteder · DMI oceanObs " + b.wo + " · Open-Meteo Marine")}`);
    ok("baths", `${S.baths.length} bathing spots`);
  } else fail("baths", baths.reason);
}
function nearestWater(ll) {
  if (!S.waterTemps.length) return null;
  return S.waterTemps.map((w) => ({ ...w, d: distKm(ll, [w.lon, w.lat]) })).sort((a, b) => a.d - b.d)[0];
}

async function loadHappening() {
  source("events", "City events", "kk.dk permits for events on public space");
  source("notices", "Traffic notices", "kk.dk: demonstrations, events, roadworks");
  const now = new Date(), today = now.toISOString().slice(0, 10), week = new Date(now.getTime() + 7 * 864e5).toISOString().slice(0, 10);
  const [ev, tm] = await Promise.allSettled([
    getJSON(`${KK}&typeName=k101:raaden_over_vej_events_anonym_aktuelt&propertyName=arrangementnavn,kategori,lokation,aktivitet_start,aktivitet_slut,forventet_deltagerantal,arrangement_beskrivelse,wkb_geometry&CQL_FILTER=${encodeURIComponent("arrangementnavn IS NOT NULL")}`),
    getJSON(`${KK}&typeName=k101:trafikmelding&CQL_FILTER=${encodeURIComponent(`sluttidspunkt > '${now.toISOString().slice(0, 19)}Z'`)}`),
  ]);
  clearMarkers("happening");
  if (ev.status === "fulfilled") {
    // Keep events active within the next 7 days; one pin per event name + place.
    const seen = new Set();
    S.events = ev.value.features.filter((f) => {
      const p = f.properties, s = (p.aktivitet_start || "").slice(0, 10), e = (p.aktivitet_slut || "").slice(0, 10);
      if (!s || s > week || (e && e < today)) return false;
      if (/fodhvilere|plantekasser|juleudsmykning/i.test(p.arrangementnavn)) return false; // permanent street furniture, not happenings
      const k = p.arrangementnavn + "|" + (p.lokation || "").split(/[ (]/)[0];
      if (seen.has(k)) return false; seen.add(k); return Boolean(f.geometry);
    }).map((f) => ({ ...f.properties, c: centroid(f.geometry) }));
    setGeo("events", fc(S.events.map((p) => pointF(p.c[0], p.c[1], {
      name: p.arrangementnavn, cat: p.kategori, loc: p.lokation, start: (p.aktivitet_start || "").slice(0, 10), end: (p.aktivitet_slut || "").slice(0, 10),
      crowd: p.forventet_deltagerantal || "", desc: (p.arrangement_beskrivelse || "").slice(0, 220), today: (p.aktivitet_start || "").slice(0, 10) <= today ? 1 : 0,
    }))));
    addGL("happening", { id: "events-dot", type: "circle", source: "events", paint: {
      "circle-color": ["case", ["==", ["get", "today"], 1], "#f2b33d", "rgba(242,179,61,0.35)"],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 3, 15, 8], "circle-stroke-color": "#1b1305", "circle-stroke-width": 1.5 } });
    addGL("happening", { id: "events-label", type: "symbol", source: "events", minzoom: 13.6, layout: {
      "text-field": ["get", "name"], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 11.5, "text-offset": [0, 1.1], "text-anchor": "top", "text-max-width": 10, "text-optional": true },
      paint: { "text-color": "#f2c766", "text-halo-color": "#0b1117", "text-halo-width": 1.6 } });
    popupOnClick("events-dot", (p, f) => `<div class="popup-title">${esc(p.name)}</div><div class="popup-sub">${esc(p.cat)} · ${esc(p.loc)}</div>
      <div style="margin-top:6px">${p.start === p.end ? fmtDay(new Date(p.start)) : `${fmtDay(new Date(p.start))} → ${fmtDay(new Date(p.end))}`}${p.crowd ? ` · ~${esc(p.crowd)} expected` : ""}</div>
      ${p.desc ? `<div class="popup-sub" style="margin-top:4px">${esc(p.desc)}</div>` : ""}${forYou(f.geometry.coordinates, null, p.name)}${srcLine("Københavns Kommune · permit for use of public space")}`);
    ok("events", `${S.events.length} this week`);
  } else fail("events", ev.reason);
  if (tm.status === "fulfilled") {
    S.notices = tm.value.features.filter((f) => f.geometry).map((f) => ({ ...f.properties, geom: f.geometry }));
    const special = S.notices.filter((n) => n.haendelsestype !== "Vejarbejde");
    const works = S.notices.filter((n) => n.haendelsestype === "Vejarbejde"); // filtered by time in applyTimeFilter
    setGeo("notices", fc(special.map((n) => ({ type: "Feature", geometry: n.geom, properties: { kind: n.haendelsestype, s: Date.parse(n.starttidspunkt), e: Date.parse(n.sluttidspunkt) } }))));
    addGL("happening", { id: "notice-lines", type: "line", source: "notices", paint: { "line-color": ["match", ["get", "kind"], "Demonstration", "#ff6b5a", "#f2b33d"], "line-width": 5, "line-opacity": 0.85, "line-dasharray": [1.5, 1] } }, firstSymbol());
    special.forEach((n) => {
      const c = centroid(n.geom), s = new Date(n.starttidspunkt), e = new Date(n.sluttidspunkt);
      const m = addMarker("happening", c, `${n.haendelsestype === "Demonstration" ? "📣" : "🎪"} ${fmtDay(s).split(" ")[0]} ${fmtTime(s)}`, "plan demo",
        `<div class="popup-title">${esc(n.haendelsestype)}</div><div class="popup-sub">${esc(n.stedfaestelse)}</div>
         <div style="margin-top:6px">${fmtDay(s)} ${fmtTime(s)}–${fmtTime(e)} · ${esc(n.trafikalt_restriktion || "")}</div>
         ${n.yderligere_information ? `<div class="popup-sub" style="margin-top:4px">${esc(n.yderligere_information).slice(0, 220)}</div>` : ""}
         ${forYou(c, flatCoords(n.geom), n.haendelsestype + "|" + n.starttidspunkt + "|" + n.stedfaestelse)}${srcLine("Københavns Kommune · trafikmelding")}`);
      m._s = s.getTime(); m._e = e.getTime();
    });
    setGeo("works", fc(works.map((n) => ({ type: "Feature", geometry: n.geom, properties: { where: n.stedfaestelse, restr: n.trafikalt_restriktion, until: n.sluttidspunkt, s: Date.parse(n.starttidspunkt), e: Date.parse(n.sluttidspunkt) } }))));
    addGL("roadworks", { id: "works", type: "line", source: "works", paint: { "line-color": "#ff6b5a", "line-width": ["interpolate", ["linear"], ["zoom"], 11, 2, 16, 7], "line-opacity": 0.8 } }, firstSymbol());
    popupOnClick("works", (p) => `<div class="popup-title">Roadworks</div><div class="popup-sub">${esc(p.where)}</div><div style="margin-top:6px">${esc(p.restr)} · until ${fmtDay(new Date(p.until))}</div>${srcLine("Københavns Kommune · trafikmelding")}`);
    ok("notices", `${special.length} demos/events · ${works.filter((n) => n.starttidspunkt <= now.toISOString()).length} roadworks now, ${works.filter((n) => n.starttidspunkt > now.toISOString()).length} coming`);
    applyTimeFilter();
  } else fail("notices", tm.reason);
}

// Server endpoints (Cloudflare Pages Functions) first, committed snapshots second,
// so the same files also run on a plain static host.
async function fallbackJSON(apiPath, snapshot) {
  try { return await getJSON(`api/${apiPath}`); }
  catch { return await getJSON(`data/${snapshot}.json?t=${Math.floor(Date.now() / 60000)}`); }
}
async function loadLive(name, label, detail) {
  if (!SOURCES[name]) source(name, label, detail);
  try {
    let d, live = true;
    try { d = await getJSON(`api/${name}`); } catch { live = false; d = await getJSON(`data/${name}.json?t=${Math.floor(Date.now() / 60000)}`); }
    S[name] = d; ok(name, `${d.count} · ${live ? "live" : "snapshot " + ago(new Date(d.fetched))}`, new Date(d.fetched)); return d;
  } catch (e) { fail(name, e); }
}
async function loadFlights() {
  const d = await loadLive("flights", "Flights", "adsb.lol ADS-B");
  if (!d) return;
  setGeo("flights", fc(d.aircraft.map((a) => pointF(a.lon, a.lat, { ...a, altTxt: a.alt === "ground" ? "on ground" : `${a.alt} ft`, rot: a.track ?? 0 }))));
  addGL("flights", { id: "flights", type: "symbol", source: "flights", layout: { "icon-image": "plane", "icon-size": ["interpolate", ["linear"], ["zoom"], 9, 0.55, 14, 0.9], "icon-rotate": ["get", "rot"], "icon-rotation-alignment": "map", "icon-allow-overlap": true } });
  if (!loadFlights.wired) { loadFlights.wired = true; popupOnClick("flights", (p) => `<div class="popup-title">✈ ${esc(p.flight || p.reg || p.hex)}</div><div class="popup-sub">${esc([p.type, p.reg].filter(Boolean).join(" · "))}</div>
    <div style="margin-top:6px">${esc(p.altTxt)}${p.gs != null && p.gs !== "null" ? ` · ${Math.round(p.gs)} kt` : ""}${p.track != null && p.track !== "null" ? ` · heading ${Math.round(p.track)}°` : ""}</div>${srcLine("adsb.lol (ODbL) · " + fmtTime(new Date(S.flights.fetched)))}`); }
}

/* Energi Data Service: no usable CORS for browsers (it sends Access-Control-Allow-Origin
 * only when the request has no Origin header; checked 28 Nov 2026), so the Cloudflare
 * function first, the snapshot second. */
async function loadEnergy() {
  const d = await loadLive("energy", "Electricity", "Energi Data Service DK2");
  if (!d) return;
  S.co2 = d.co2; S.prices = d.prices; S.co2prog = d.co2prog;
  SOURCES.energy.note = `${Math.round(S.co2.CO2Emission)} g CO₂/kWh · ${d.live ? "live" : "snapshot " + ago(new Date(d.fetched))}`; renderSources();
}

/* Cameras: public webcams (Windy) and official road cameras (Trafikverket), which need keys
 * and come only from the server endpoints, plus a few public cameras that are not on Windy.
 * Those are plain image URLs published by their operators, so they work on every version.
 * Checked live on 30 Nov 2026. Øresundsbron rejects query strings (HTTP 400), so no cache-busting. */
const FIXED_CAMS = [
  { id: "oresund-pylon-west", title: "Øresund Bridge pylon camera, facing west", city: "Øresundsbron",
    lat: 55.5760, lon: 12.8234, image: "https://www.oresundsbron.com/cams/pylonwest",
    every: "updates every 10 s", credit: "Øresundsbron", detail: "https://www.oresundsbron.com/en/pylon-camera" },
  { id: "oresund-pylon-east", title: "Øresund Bridge pylon camera, facing east", city: "Øresundsbron",
    lat: 55.5744, lon: 12.8306, image: "https://www.oresundsbron.com/cams/pyloneast",
    every: "updates every 10 s", credit: "Øresundsbron", detail: "https://www.oresundsbron.com/en/pylon-camera" },
  { id: "herlev-vejret", title: "Herlev weather station sky camera", city: "Herlev",
    lat: 55.72271, lon: 12.44124, image: "https://images.webcamgalore.com/5153-current-webcam-Herlev.jpg",
    every: "about hourly", credit: "Herlev Vejret via Webcam Galore", detail: "https://www.webcamgalore.com/webcam/Denmark/Herlev/5153.html" },
  { id: "karlstrup-vejr", title: "Karlstrup weather station camera", city: "Karlstrup",
    lat: 55.5526, lon: 12.2032, image: "https://images.webcamgalore.com/25873-current-webcam-Karlstrup.jpg",
    every: "about hourly", credit: "Karlstrup Weather Station via Webcam Galore", detail: "https://www.webcamgalore.com/webcam/Denmark/Karlstrup/25873.html" },
];
const camLabel = (c) => c.src === "windy" ? "Windy Webcams" : c.src === "trafikverket" ? "Trafikverket" : c.credit;
S.cameras = [];
async function loadCameras() {
  source("webcams", "Webcams", "Windy Webcams, public webcams");
  source("roadcams", "Road cameras", "Trafikverket, Øresund side");
  source("fixedcams", "Other cameras", "Øresundsbron pylons, Herlev and Karlstrup weather stations");
  const [w, t] = await Promise.allSettled([getJSON("api/webcams"), getJSON("api/trafikcams")]);
  const why = (r) => {
    const m = String(r.reason?.message || r.reason);
    if (/HTTP 503/.test(m)) return "API key not set in Cloudflare yet";
    if (/HTTP 404|Unexpected token|JSON/.test(m)) return "only on the Cloudflare version";
    return m;
  };
  const cams = [];
  if (w.status === "fulfilled" && !w.value.error) {
    w.value.webcams.forEach((c) => cams.push({ ...c, src: "windy" }));
    ok("webcams", `${w.value.webcams.length} webcams`, new Date(w.value.fetched));
  } else fail("webcams", w.status === "fulfilled" ? w.value.error : why(w));
  if (t.status === "fulfilled" && !t.value.error) {
    t.value.cameras.forEach((c) => cams.push({ ...c, src: "trafikverket" }));
    ok("roadcams", `${t.value.cameras.length} road cameras`, new Date(t.value.fetched));
  } else fail("roadcams", t.status === "fulfilled" ? t.value.error : why(t));
  FIXED_CAMS.forEach((c) => cams.push({ ...c, src: "fixed" }));
  ok("fixedcams", `${FIXED_CAMS.length} cameras`);
  S.cameras = cams;
  setGeo("cameras", fc(cams.map((c) => pointF(c.lon, c.lat, c))));
  addGL("cameras", { id: "cameras", type: "symbol", source: "cameras", layout: { "icon-image": "camera", "icon-size": ["interpolate", ["linear"], ["zoom"], 9, 0.5, 14, 0.85], "icon-allow-overlap": true } });
  if (!loadCameras.wired) { loadCameras.wired = true; popupOnClick("cameras", (p) => cameraPopup(p)); }
}
function cameraPopup(p) {
  const when = p.updated && p.updated !== "null" ? fmtTime(new Date(p.updated)) : "";
  const credit = p.src === "windy"
    ? `Webcam via <a style="color:#ff9fc8" target="_blank" rel="noopener" href="${esc(p.detail || "https://www.windy.com/webcams")}">Windy.com</a>`
    : p.src === "fixed"
      ? `Camera: <a style="color:#ff9fc8" target="_blank" rel="noopener" href="${esc(p.detail)}">${esc(p.credit)}</a> · ${esc(p.every)}`
      : "Trafikverket road camera";
  return `<img class="cam-img" src="${esc(p.image)}" alt="Live view: ${esc(p.title)}" loading="lazy">
    <div class="popup-title">📷 ${esc(p.title)}</div>${p.city ? `<div class="popup-sub">${esc(p.city)}</div>` : ""}
    ${forYou([+p.lon, +p.lat])}<div class="popup-src">${credit}${when ? " · image " + when : ""}</div>`;
}
function openCamera(c) {
  map.flyTo({ center: [c.lon, c.lat], zoom: 14 });
  new maplibregl.Popup({ offset: 10, maxWidth: "320px" }).setLngLat([c.lon, c.lat]).setHTML(cameraPopup(c)).addTo(map);
}

async function loadLightning() {
  source("lightning", "Lightning", "DMI lightning sensors, last 24 h");
  try {
    const since = new Date(Date.now() - 864e5).toISOString().slice(0, 19) + "Z";
    const d = await getJSON(`${DMI}/lightningdata/collections/observation/items?bbox=10.5,54.5,14.5,56.6&datetime=${since}/..&limit=1000`);
    S.lightning = d.features;
    setGeo("lightning", d);
    addGL("weather", { id: "lightning", type: "circle", source: "lightning", paint: { "circle-color": "#ffe14d", "circle-radius": 4, "circle-blur": 0.4 } });
    ok("lightning", `${d.features.length} strikes near Zealand`);
  } catch (e) { fail("lightning", e); }
}

/* Picks: events found by the owner's event scouts (Songkick, Meetup, Luma, IDA, KU, libraries,
 * venues), exported from the vault with places from OpenStreetMap. The "AI estimate" fields
 * (indoor/outdoor, language, crowd, price, tags, what to expect) come from a language model
 * and are always shown labelled as estimates. */
S.picks = []; S.pickGroups = [];
const evStart = (e) => new Date(e.start);
const evEnd = (e) => (e.end ? new Date(e.end) : new Date(evStart(e).getTime() + 3 * 3600e3));
const dayKey = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d); // YYYY-MM-DD in Copenhagen
const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "");
const rankPick = (a, b) => (b.pick - a.pick) || ((b.score ?? 0) - (a.score ?? 0)) || (evStart(a) - evStart(b));
function picksTonight() {
  const now = new Date(), today = dayKey(now);
  return S.picks.filter((e) => evEnd(e) > now && dayKey(evStart(e)) <= today).sort(rankPick);
}
function aiLine(a) {
  if (!a) return "";
  const lang = { da: "in Danish", en: "in English", mixed: "Danish/English" }[a.language];
  const bits = [a.setting !== "unknown" && a.setting, lang, a.crowd !== "unknown" && `${a.crowd} crowd`,
    a.price_dkk === 0 ? "free" : a.price_dkk != null && `from ${Math.round(a.price_dkk)} kr`, ...(a.good_for || [])].filter(Boolean);
  if (!bits.length && !a.expect) return "";
  return `<div class="ai-est"><span class="ai-tag">AI estimate</span> ${esc(bits.join(" · "))}${a.expect ? `<div>${esc(a.expect)}</div>` : ""}</div>`;
}
function pickItem(e) {
  const url = safeUrl(e.url), s = evStart(e);
  const title = url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(e.title)}</a>` : esc(e.title);
  const cost = e.cost && !/unknown|verify/i.test(e.cost) ? ` · ${esc(e.cost)}` : "";
  return `<div class="pick-item"><div class="popup-title">${e.pick ? "★ " : ""}${title}</div>
    <div class="popup-sub">${fmtDay(s)} ${fmtTime(s)} · ${esc(e.location)}${cost}${e.placedBy === "ai-address" ? " · <i>place estimated by AI</i>" : ""}</div>
    ${e.summary ? `<div class="popup-sub">${esc(e.summary.slice(0, 170))}</div>` : ""}${aiLine(e.ai)}
    ${e.why ? `<div class="for-you">✦ Why the scout picked it: ${esc(e.why.slice(0, 170))}</div>` : ""}</div>`;
}
function picksPopup(g) {
  const head = g.length > 1 ? `<div class="popup-sub"><b>${g.length} events here</b>, soonest first</div>` : "";
  const more = g.length > 6 ? `<div class="popup-sub">+ ${g.length - 6} more at this place</div>` : "";
  return `<div class="picks-pop">${head}${g.slice(0, 6).map(pickItem).join("")}${more}</div>${srcLine("Event scouts · " + esc(g[0].source))}`;
}
/* Group the picks on at the selected time (all upcoming at "now") per place and draw them. */
function drawPicks() {
  const win = timeWindow(), today = dayKey(new Date()), groups = {};
  S.picks.filter((e) => !win || onDuring(evStart(e), evEnd(e), win))
    .forEach((e) => (groups[e.lat.toFixed(4) + "," + e.lon.toFixed(4)] ||= []).push(e));
  S.pickGroups = Object.values(groups).map((g) => g.sort((a, b) => evStart(a) - evStart(b)));
  setGeo("picks", fc(S.pickGroups.map((g, i) => pointF(g[0].lon, g[0].lat, {
    g: i, n: g.length, pick: g.some((e) => e.pick) ? 1 : 0, today: g.some((e) => dayKey(evStart(e)) <= today) ? 1 : 0,
    label: (g[0].pick ? "★ " : "") + g[0].title.slice(0, 42) + (g.length > 1 ? `  +${g.length - 1}` : ""),
  }))));
}
async function loadPicks() {
  source("picks", "Event scouts", "Songkick, Meetup, Luma, IDA, KU, venues · AI estimates");
  try {
    const d = await getJSON(`data/scout-events.json?t=${Math.floor(Date.now() / 600000)}`);
    S.picks = d.events.filter((e) => evEnd(e) > new Date());
    drawPicks();
    addGL("picks", { id: "picks-dot", type: "circle", source: "picks", paint: {
      "circle-color": ["case", ["==", ["get", "pick"], 1], "#7ee7a8", "rgba(126,231,168,0.45)"],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, ["+", 3, ["min", ["get", "n"], 5]], 15, ["+", 7, ["*", 1.4, ["min", ["get", "n"], 8]]]],
      "circle-stroke-color": ["case", ["==", ["get", "today"], 1], "#ffffff", "#0b2416"],
      "circle-stroke-width": ["case", ["==", ["get", "today"], 1], 2, 1.2] } });
    addGL("picks", { id: "picks-label", type: "symbol", source: "picks", minzoom: 13.8, layout: {
      "text-field": ["get", "label"], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 11, "text-offset": [0, 1.2],
      "text-anchor": "top", "text-max-width": 11, "text-optional": true }, paint: { "text-color": "#9ff0c0", "text-halo-color": "#0b1117", "text-halo-width": 1.6 } });
    if (!loadPicks.wired) { loadPicks.wired = true; popupOnClick("picks-dot", (p) => picksPopup(S.pickGroups[p.g])); }
    ok("picks", `${S.picks.length} events · ${picksTonight().length} today · ${d.unplaced} without a place`, new Date(d.exported));
  } catch (e) { fail("picks", e); }
}

/* Places: municipal points of interest from the same kk.dk WFS. */
const PLACE_KINDS = [
  { t: "biblioteker", kind: "Library", plural: "libraries", icon: "📚", color: "#9fb7ff", name: (p) => p.navn, sub: (p) => `${p.adresse}, ${p.post_nr} ${p.postdistrikt}`, link: (p) => p.link },
  { t: "kulturhus", kind: "Culture house", plural: "culture houses", icon: "🎭", color: "#c9a7ff", name: (p) => p.navn, sub: (p) => `${p.adresse}, ${p.post_nr} ${p.postdistrikt}`, link: (p) => p.link },
  { t: "genbrugsstation", kind: "Recycling station", plural: "recycling stations", icon: "♻️", color: "#7fd38a", name: (p) => p.navn, sub: (p) => p.adresse, extra: (p) => [p.aabningstider_1, p.aabningstider_2, p.lukket].filter(Boolean).join(" · ") },
  { t: "legeplads", kind: "Playground", plural: "playgrounds", icon: "🛝", color: "#ffd48a", name: (p) => p.navn, sub: (p) => [p.adressebeskrivelse, p.bydel].filter(Boolean).join(" · "), extra: (p) => (p.beskrivelse || "").slice(0, 160), link: (p) => p.link },
  { t: "hundeomraader", kind: "Dog area", plural: "dog areas", icon: "🐕", color: "#d9b38c", name: (p) => p.parknavn, sub: (p) => p.omraade_type },
];
async function loadPlaces() {
  source("places", "Places", "kk.dk: libraries, culture houses, recycling, playgrounds, dog areas");
  const res = await Promise.allSettled(PLACE_KINDS.map((k) => getJSON(`${KK}&typeName=k101:${k.t}`)));
  const feats = [], counts = [];
  res.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    const k = PLACE_KINDS[i]; let n = 0;
    r.value.features.forEach((f) => {
      const c = f.geometry?.type === "MultiPoint" ? f.geometry.coordinates[0] : f.geometry?.type === "Point" ? f.geometry.coordinates : null;
      if (!c) return; n++;
      const p = f.properties;
      feats.push(pointF(c[0], c[1], { kind: k.kind, icon: k.icon, color: k.color, name: k.name(p) || k.kind, sub: k.sub(p) || "", extra: k.extra?.(p) || "", link: safeUrl(k.link?.(p)) }));
    });
    counts.push(`${n} ${k.plural}`);
  });
  if (!feats.length) return fail("places", res.find((r) => r.status === "rejected")?.reason || new Error("no places"));
  setGeo("places", fc(feats));
  addGL("places", { id: "places", type: "circle", source: "places", paint: { "circle-color": ["get", "color"], "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.4, 13, 3, 15, 6], "circle-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0.5, 14, 0.85], "circle-stroke-color": "#0b1117", "circle-stroke-width": 1 } }, firstSymbol());
  addGL("places", { id: "places-label", type: "symbol", source: "places", minzoom: 15, layout: { "text-field": ["concat", ["get", "icon"], " ", ["get", "name"]], "text-font": ["Montserrat SemiBold", "Open Sans Bold"], "text-size": 10.5, "text-offset": [0, 1], "text-anchor": "top", "text-max-width": 10, "text-optional": true }, paint: { "text-color": "#c3cfdb", "text-halo-color": "#0b1117", "text-halo-width": 1.4 } });
  popupOnClick("places", (p, f) => `<div class="popup-title">${p.icon} ${esc(p.name)}</div><div class="popup-sub">${esc(p.kind)} · ${esc(p.sub)}</div>
    ${p.extra ? `<div class="popup-sub" style="margin-top:4px">${esc(p.extra)}</div>` : ""}${forYou(f.geometry.coordinates)}
    ${p.link ? `<div class="popup-src"><a style="color:#9fb7ff" target="_blank" rel="noopener" href="${esc(p.link)}">Website ↗</a></div>` : srcLine("Københavns Kommune")}`);
  ok("places", counts.join(" · "));
}

/* Northern lights: NOAA's planetary Kp forecast (3-hour blocks), joined with Open-Meteo cloud cover. */
async function loadAurora() {
  source("aurora", "Northern lights", "NOAA SWPC planetary Kp forecast");
  try {
    const d = await getJSON("https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json");
    const rows = (Array.isArray(d[0]) ? d.slice(1).map((r) => ({ time_tag: r[0], kp: r[1], observed: r[2] })) : d)
      .map((r) => ({ t: new Date(r.time_tag.replace(" ", "T") + "Z"), kp: +r.kp, kind: r.observed })).filter((r) => !isNaN(r.kp));
    const now = Date.now(), next = rows.filter((r) => r.t.getTime() >= now - 3 * 3600e3 && r.t.getTime() <= now + 18 * 3600e3);
    const peak = next.reduce((a, b) => (b.kp > a.kp ? b : a), next[0] || rows.at(-1));
    const cur = [...rows].reverse().find((r) => r.t.getTime() <= now) || rows[0];
    S.aurora = { rows, tonightMax: peak.kp, peakT: peak.t, nowKp: cur.kp };
    ok("aurora", `Kp ${cur.kp.toFixed(1)} now · up to ${peak.kp.toFixed(1)} in the next 18 h`);
  } catch (e) { fail("aurora", e); }
}

const LAZY = {
  toilets: once(async () => {
    source("toilets", "Public toilets", "kk.dk toiletafdelinger");
    try {
      const d = await getJSON(`${KK}&typeName=k101:toiletafdelinger&propertyName=kaldenavn_lokation,vejnavn_husnummer,bydel,wkb_geometry`);
      setGeo("toilets", d);
      // Small at city zoom and drawn under the picks, so 300+ toilets don't bury them.
      addGL("toilets", { id: "toilets", type: "circle", source: "toilets", paint: { "circle-color": "#b9c4cf", "circle-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0.45, 14, 0.9], "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.2, 13, 2.5, 16, 6] } }, map.getLayer("places") ? "places" : firstSymbol());
      popupOnClick("toilets", (p) => `<div class="popup-title">🚻 ${esc(p.kaldenavn_lokation)}</div><div class="popup-sub">${esc(p.vejnavn_husnummer)} · ${esc(p.bydel)}</div>${srcLine("Københavns Kommune")}`);
      ok("toilets", `${d.features.length} toilets`);
    } catch (e) { fail("toilets", e); }
  }),
  discover: once(async () => {
    source("wiki", "Discover", "Wikipedia geosearch");
    try {
      const c = map.getCenter();
      const d = await getJSON(`https://en.wikipedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${c.lat}|${c.lng}&ggsradius=10000&ggslimit=80&prop=coordinates|extracts|pageimages&exintro=1&explaintext=1&exsentences=2&exlimit=max&piprop=thumbnail&pithumbsize=240&format=json&origin=*`);
      const pages = Object.values(d.query?.pages || {}).filter((p) => p.coordinates);
      setGeo("wiki", fc(pages.map((p) => pointF(p.coordinates[0].lon, p.coordinates[0].lat, { title: p.title, extract: p.extract || "", img: p.thumbnail?.source || "" }))));
      addGL("discover", { id: "wiki", type: "circle", source: "wiki", paint: { "circle-color": "#cdb8ff", "circle-radius": 5, "circle-stroke-color": "#2a1f45", "circle-stroke-width": 1.5 } });
      popupOnClick("wiki", (p) => `${p.img ? `<img src="${esc(p.img)}" alt="" style="width:100%;border-radius:8px;margin-bottom:6px">` : ""}<div class="popup-title">${esc(p.title)}</div><div class="popup-sub">${esc(p.extract).slice(0, 260)}</div><div class="popup-src"><a style="color:#cdb8ff" target="_blank" rel="noopener" href="https://en.wikipedia.org/wiki/${encodeURIComponent(p.title)}">Read on Wikipedia ↗</a></div>`);
      ok("wiki", `${pages.length} places`);
    } catch (e) { fail("wiki", e); }
  }),
};
function once(fn) { let p; return () => (p ||= fn()); }

function weatherAt(t) {
  const h = S.weather?.hourly; if (!h) return null;
  const k = hourIndex(h.time, t);
  return { temp: h.temperature_2m[k], precip: h.precipitation[k], prob: h.precipitation_probability?.[k], wind: h.wind_speed_10m[k], code: h.weather_code[k], t: h.time[k] };
}

/* ---------- header line ---------- */
const WMO = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Snow", 73: "Snow", 75: "Heavy snow", 80: "Showers", 81: "Showers", 82: "Heavy showers", 95: "Thunderstorm" };
function renderNow(t = currentT()) {
  const parts = [];
  const isNow = Math.abs(t * 1000 - Date.now()) < 20 * 60000;
  if (S.weather) {
    const w = isNow ? { temp: S.weather.current.temperature_2m, precip: S.weather.current.precipitation, wind: S.weather.current.wind_speed_10m, code: S.weather.current.weather_code } : weatherAt(t);
    parts.push(`<b>${Math.round(w.temp)}°</b> ${WMO[w.code] || ""}${w.precip > 0 ? ` ${w.precip.toFixed(1)} mm` : ""} · wind ${Math.round(w.wind)} m/s`);
  } else if (S.stations.length) {
    const s = S.stations.map((s) => ({ ...s, d: distKm(CPH, [s.lon, s.lat]) })).sort((a, b) => a.d - b.d)[0];
    parts.push(`<b>${s.temp.toFixed(1)}°</b> at DMI ${esc(s.name)}`);
  }
  if (S.air && airCovers(t)) { const a = airAt(t), avg = Math.round(a.reduce((s, p) => s + p.aqi, 0) / a.length); parts.push(`air ${avg <= 20 ? "good" : avg <= 40 ? "fair" : avg <= 60 ? "moderate" : "poor"} (AQI ${avg})`); }
  const w = S.waterTemps.find((w) => /Københavns Havn/.test(w.name)) || S.waterTemps[0];
  if (w) parts.push(`harbour ${w.temp.toFixed(1)}°`);
  if (S.co2) parts.push(`grid ${Math.round(S.co2.CO2Emission)} g CO₂/kWh`);
  if (S.lightning.length) parts.push(`⚡ ${S.lightning.length} strikes 24 h`);
  if (S.picks.length && isNow) { const n = picksTonight().length; if (n) parts.push(`${n} scout picks tonight`); }
  if (S.aurora && isNow) parts.push(`aurora Kp ${S.aurora.nowKp.toFixed(1)}${S.aurora.tonightMax >= 5 ? ` → ${S.aurora.tonightMax.toFixed(1)} ✦` : ""}`);
  if (S.weather?.daily && isNow) parts.push(`sunset ${fmtTime(new Date(S.weather.daily.sunset[0] * 1000))}`);
  $("now-line").innerHTML = parts.join(" · ") || "Live data unavailable right now";
}

/* ---------- time slider: real radar frames (past), then hourly for 24 h, then 3-hourly to 7 days ----------
 * Time mode: at "now" (any radar frame) every layer shows everything upcoming. Further right, events,
 * demonstrations and roadworks show only what is on in a 3-hour window from the slider time; the
 * busy bar above the slider counts scout picks and demonstrations per step. Live layers (flights,
 * cameras, stations) always show now. */
const WINDOW_S = 3 * 3600;
const isNowStep = (st) => !st || st.radar !== null || st.now;
function timeWindow() {
  const st = S.steps[S.timeIndex];
  return isNowStep(st) ? null : { from: st.t * 1000, to: (st.t + WINDOW_S) * 1000 };
}
const ms = (d) => (d instanceof Date ? d.getTime() : +d);
function onDuring(s, e, win) { return ms(s) < win.to && ms(e) > win.from; }
function markerInTime(m) {
  if (m._s == null) return true;
  const w = timeWindow();
  return w ? onDuring(m._s, m._e, w) : m._e > Date.now();
}
function applyTimeFilter() {
  const w = timeWindow(), at = w ? w.from : Date.now();
  if (S.picks.length) drawPicks();
  const day = dayKey(new Date(at));
  const evF = w ? ["all", ["<=", ["get", "start"], day], ["any", ["==", ["get", "end"], ""], [">=", ["get", "end"], day]]] : null;
  ["events-dot", "events-label"].forEach((id) => map.getLayer(id) && map.setFilter(id, evF));
  if (map.getLayer("notice-lines")) map.setFilter("notice-lines", w ? ["all", ["<", ["get", "s"], w.to], [">", ["get", "e"], w.from]] : null);
  if (map.getLayer("works")) map.setFilter("works", ["all", ["<", ["get", "s"], w ? w.to : at + 1], [">", ["get", "e"], at]]);
  applyVisibility("happening");
}
function stepWindow(st) { const from = (isNowStep(st) ? Date.now() / 1000 : st.t) * 1000; return { from, to: from + WINDOW_S * 1000 }; }
function busyAt(win) {
  return {
    picks: S.picks.filter((e) => onDuring(evStart(e), evEnd(e), win)).length,
    demos: S.notices.filter((n) => n.haendelsestype !== "Vejarbejde" && onDuring(Date.parse(n.starttidspunkt), Date.parse(n.sluttidspunkt), win)).length,
  };
}
const tickLeft = (i) => `calc(8px + (100% - 16px) * ${(i / Math.max(1, S.steps.length - 1)).toFixed(4)})`;
function renderBusy() {
  S.busy = S.steps.map((st) => busyAt(stepWindow(st)));
  const max = Math.max(1, ...S.busy.map((b) => b.picks + b.demos));
  $("busy").innerHTML = S.busy.map((b, i) => `<i style="height:${Math.max(4, Math.round(100 * (b.picks + b.demos) / max))}%" class="${b.demos ? "demo" : ""}${i === S.timeIndex ? " cur" : ""}"></i>`).join("");
}
function buildSteps() {
  const steps = S.radarFrames.map((f, i) => ({ t: f.time, radar: i }));
  if (!steps.length) steps.push({ t: Math.floor(Date.now() / 1000), radar: null, now: true });
  const last = steps.at(-1).t, firstHour = Math.ceil(last / 3600) * 3600, end = last + 7 * 86400;
  for (let t = firstHour; t <= end; t += t < firstHour + 24 * 3600 ? 3600 : 3 * 3600) steps.push({ t, radar: null });
  S.steps = steps;
  const nowIdx = Math.max(0, S.radarFrames.length - 1);
  const slider = $("slider");
  slider.max = steps.length - 1;
  S.timeIndex = nowIdx;
  slider.value = S.timeIndex;
  // "now" ends at its position (over the radar past); each day label starts at its day's first step,
  // so the two never collide and every day, Sunday included, gets a label.
  const marks = [{ i: nowIdx, label: "now", cls: "tk-now" }];
  steps.forEach((st, i) => {
    if (i > nowIdx && dayKey(new Date(st.t * 1000)) !== dayKey(new Date(steps[i - 1].t * 1000)))
      marks.push({ i, label: new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: TZ }).format(new Date(st.t * 1000)), cls: i / (steps.length - 1) > 0.93 ? "tk-end" : "tk-day" });
  });
  $("ticks").innerHTML = marks.map((m) => `<span class="${m.cls}" style="left:${tickLeft(m.i)}">${m.label}</span>`).join("");
  showStep(S.timeIndex);
}
function currentT() { return S.steps[S.timeIndex]?.t ?? Date.now() / 1000; }
function showStep(i) {
  S.timeIndex = +i; const st = S.steps[i]; if (!st) return;
  S.radarFrames.forEach((_, k) => map.getLayer("radar-" + k) && map.setPaintProperty("radar-" + k, "raster-opacity", k === st.radar ? 0.75 : 0));
  if (lensMap) lensShowRadar(st.radar);
  const d = new Date(st.t * 1000), sameDay = dayKey(d) === dayKey(new Date());
  $("clock").textContent = sameDay ? fmtTime(d) : `${new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: TZ }).format(d)} ${fmtTime(d)}`;
  const b = S.busy?.[i], busyTxt = b && !isNowStep(st) ? ` · ${b.picks} picks${b.demos ? `, ${b.demos} demos` : ""} on` : "";
  if (st.radar !== null) {
    $("time-note").textContent = st.radar === S.radarFrames.length - 1 ? "Latest radar frame" : `Radar ${Math.round((Date.now() / 1000 - st.t) / 60)} min ago`;
  } else if (st.now) {
    $("time-note").textContent = "Now";
  } else {
    const w = weatherAt(st.t);
    $("time-note").textContent = (w ? `Forecast · ${w.precip > 0.05 ? `${w.precip.toFixed(1)} mm rain` : "dry"}${w.prob != null ? ` (${w.prob}%)` : ""}` : "Forecast") + busyTxt;
  }
  document.querySelectorAll("#busy i").forEach((el, k) => el.classList.toggle("cur", k === S.timeIndex));
  drawAir(st.t); renderNow(st.t); applyTimeFilter(); rerunTimeAnswer();
}
$("slider").addEventListener("input", (e) => { stopPlay(); showStep(e.target.value); });
let playTimer = null;
function stopPlay() { clearInterval(playTimer); playTimer = null; $("play").textContent = "▶"; }
$("play").addEventListener("click", () => {
  if (playTimer) return stopPlay();
  // Play animates the radar and the next 12 hours; drag the slider for the rest of the week.
  const n = Math.min(S.steps.length, S.radarFrames.length + 12);
  $("play").textContent = "❚❚"; let i = 0;
  playTimer = setInterval(() => { showStep(i); $("slider").value = i; i = (i + 1) % n; }, 650);
});

/* ---------- the lens: a second map, clipped to a draggable circle ---------- */
let lensReady = false, lensMap = null, lensMode = "air", lensPos = null, lensR = Math.min(140, Math.round(window.innerWidth * 0.3));
function toggleLens(on) {
  if (on && !lensMap) createLens();
  $("lens-wrap").hidden = !on;
  if (on) { lensSync(); placeLens(); }
}
function createLens() {
  const wrap = document.createElement("div"); wrap.id = "lens-wrap";
  wrap.innerHTML = `<div id="lens-map"></div><div id="lens-ring" tabindex="0" aria-label="Drag the lens"><div class="lens-modes">
    <button data-m="air" class="on">Air NO₂</button><button data-m="rain">Rain</button><button data-m="heat">Temperature</button></div><div id="lens-legend"></div></div>`;
  document.body.appendChild(wrap);
  lensMap = new maplibregl.Map({ container: "lens-map", style: STYLE, interactive: false, attributionControl: false, center: map.getCenter(), zoom: map.getZoom() });
  lensMap.on("load", () => {
    lensMap.getStyle().layers.forEach((l) => { if (l.type === "symbol") lensMap.setLayoutProperty(l.id, "visibility", "none"); });
    lensMap.addLayer({ id: "dim", type: "background", paint: { "background-color": "#05080b", "background-opacity": 0.35 } });
    const glow = (id) => {
      lensMap.addSource(id, { type: "geojson", data: fc([]) });
      lensMap.addLayer({ id, type: "circle", source: id, layout: { visibility: "none" }, paint: {
        "circle-color": ["interpolate", ["linear"], ["get", "v"], 0, id === "heat" ? "#2b5bff" : "#19c3a0", 0.35, id === "heat" ? "#4fc3ff" : "#7be36b", 0.6, "#f2d33d", 0.8, "#f2913d", 1, "#ff3b3b"],
        "circle-radius": ["interpolate", ["exponential", 2], ["zoom"], 9, id === "heat" ? 60 : 45, 12, id === "heat" ? 420 : 330, 14, 1600],
        "circle-blur": 0.9, "circle-opacity": 0.75 } });
    };
    glow("air"); glow("heat");
    S.radarFrames.forEach((f, i) => {
      lensMap.addSource("r" + i, { type: "raster", tiles: [`${S.radarHost}${f.path}/256/{z}/{x}/{y}/6/1_1.png`], tileSize: 256, maxzoom: 7 });
      lensMap.addLayer({ id: "r" + i, type: "raster", source: "r" + i, layout: { visibility: "none" }, paint: { "raster-opacity": 0.95, "raster-fade-duration": 0 } });
    });
    if (S.air) lensSetData("air", lensAir(currentT()));
    if (S.stations.length) lensSetData("heat", stationHeat());
    lensReady = true;
    setLensMode(lensMode);
  });
  map.on("move", lensSync);
  const ring = $("lens-ring");
  let drag = null;
  ring.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) return; drag = { x: e.clientX - lensPos.x, y: e.clientY - lensPos.y }; ring.setPointerCapture(e.pointerId); });
  ring.addEventListener("pointermove", (e) => { if (!drag) return; lensPos = { x: e.clientX - drag.x, y: e.clientY - drag.y }; placeLens(); });
  ring.addEventListener("pointerup", () => (drag = null));
  ring.querySelector(".lens-modes").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setLensMode(b.dataset.m); });
  window.addEventListener("resize", placeLens);
}
function lensSync() { if (lensMap) lensMap.jumpTo({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() }); }
function placeLens() {
  if (!lensPos) { const c = map.project(CPH); lensPos = { x: Math.min(Math.max(c.x, lensR), window.innerWidth - lensR), y: Math.min(Math.max(c.y, lensR + 60), window.innerHeight - lensR - 150) }; }
  $("lens-map").style.clipPath = `circle(${lensR}px at ${lensPos.x}px ${lensPos.y}px)`;
  const ring = $("lens-ring"); ring.style.left = lensPos.x - lensR + "px"; ring.style.top = lensPos.y - lensR + "px"; ring.style.width = ring.style.height = lensR * 2 + "px";
}
function setLensMode(m) {
  lensMode = m;
  document.querySelectorAll(".lens-modes button").forEach((b) => b.classList.toggle("on", b.dataset.m === m));
  if (!lensReady) return;
  lensMap.setLayoutProperty("air", "visibility", m === "air" ? "visible" : "none");
  lensMap.setLayoutProperty("heat", "visibility", m === "heat" ? "visible" : "none");
  lensShowRadar(S.steps[S.timeIndex]?.radar ?? S.radarFrames.length - 1);
  updateLegend();
}
function lensShowRadar(idx) {
  if (!lensReady) return;
  const show = idx ?? S.radarFrames.length - 1;
  S.radarFrames.forEach((_, k) => lensMap.getLayer("r" + k) && lensMap.setLayoutProperty("r" + k, "visibility", lensMode === "rain" && k === show ? "visible" : "none"));
}
function lensSetData(id, data) { const s = lensMap?.getSource(id); if (s) s.setData(data); }

/* ---------- Ask the city: answers computed in the browser from the live layers ---------- */
const QUESTIONS = [
  { q: "Best picks today?", run: askPicksToday },
  { q: "What's on at the slider time?", run: askThen },
  { q: "Free this week?", run: askFree },
  { q: "Northern lights tonight?", run: askAurora },
  { q: "Dry window for a run?", run: askRun },
  { q: "What's on in the city?", run: askHappening },
  { q: "Winter dip today?", run: askDip },
  { q: "Cleanest air right now?", run: askAir },
  { q: "Greenest time to charge?", run: askCharge },
  { q: "What's flying overhead?", run: askFlights },
  { q: "Show me a live camera", run: askNearestCam },
];
function renderAsk() {
  $("ask-options").innerHTML = QUESTIONS.map((x, i) => `<button data-i="${i}">${esc(x.q)}</button>`).join("");
}
/* Ask card: on phones it starts collapsed to one line; the header expands it. An open answer
 * closes with ✕, a second tap on its question, a tap on the map, or Esc. */
const isPhone = () => matchMedia("(max-width: 760px)").matches;
let askActive = -1, askRerun = null;
function syncAskUi() {
  const open = !$("ask").classList.contains("collapsed");
  $("ask-q").setAttribute("aria-expanded", String(open));
  $("ask-close").hidden = !(!$("ask-answer").hidden || (isPhone() && open));
  layoutCards();
}
function setAskOpen(open) { $("ask").classList.toggle("collapsed", !open); syncAskUi(); }
function closeAnswer() {
  clearTimeout(askRerun); // a pending slider re-run must not reopen a closed answer
  askActive = -1; $("ask-answer").hidden = true;
  document.querySelectorAll("#ask-options button").forEach((x) => x.classList.remove("active"));
  syncAskUi();
}
async function runAsk(i) {
  askActive = i;
  document.querySelectorAll("#ask-options button").forEach((x) => x.classList.toggle("active", +x.dataset.i === i));
  const box = $("ask-answer"); box.hidden = false; box.innerHTML = "<span class='popup-sub'>Working it out from the live layers…</span>"; syncAskUi();
  try { const a = await QUESTIONS[i].run(); box.innerHTML = `<div class="headline">${a.headline}</div>${a.body || ""}<div class="evidence">${(a.evidence || []).map((x) => `<span>${esc(x)}</span>`).join("")}</div>`; }
  catch (err) { box.innerHTML = `<div class="headline">Can't answer right now</div><div class="popup-sub">${esc(err.message)}</div>`; }
  syncAskUi();
}
$("ask-options").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  if (+b.dataset.i === askActive && !$("ask-answer").hidden) return closeAnswer();
  runAsk(+b.dataset.i);
});
$("ask-q").addEventListener("click", () => { if (isPhone()) setAskOpen($("ask").classList.contains("collapsed")); });
$("ask-close").addEventListener("click", () => { if (!$("ask-answer").hidden) closeAnswer(); if (isPhone()) setAskOpen(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeAnswer(); document.querySelectorAll(".maplibregl-popup").forEach((p) => p.remove()); } });
// A slider-time answer follows the slider (debounced).
function rerunTimeAnswer() {
  if (askActive < 0 || QUESTIONS[askActive].run !== askThen || $("ask-answer").hidden) return;
  clearTimeout(askRerun);
  askRerun = setTimeout(async () => {
    if (askActive < 0 || $("ask-answer").hidden) return;
    askThen.quiet = true; try { await runAsk(askActive); } finally { askThen.quiet = false; }
  }, 300);
}

/* Cards are positioned from their real heights, so the Ask card sits above the time card and the
 * map controls above both (the fixed 128px offset overlapped by 12px). */
function layoutCards() {
  const r = document.documentElement.style;
  r.setProperty("--bottom-h", document.querySelector(".bottom").offsetHeight + "px");
  r.setProperty("--ask-h", $("ask").offsetHeight + "px");
}
new ResizeObserver(layoutCards).observe(document.querySelector(".bottom"));
new ResizeObserver(layoutCards).observe($("ask"));
if (isPhone()) setAskOpen(false);
// Crossing the phone/desktop width (rotation, resize): desktop always shows the card open.
matchMedia("(max-width: 760px)").addEventListener("change", (e) => setAskOpen(!e.matches || !$("ask-answer").hidden));
// Popups live inside the map's stacking context, below the cards; on phones they show as a bottom
// sheet, and the Ask and time cards step aside while one is open.
new MutationObserver(() => document.body.classList.toggle("sheet-open", Boolean(document.querySelector("#map .maplibregl-popup"))))
  .observe($("map"), { childList: true, subtree: true });
$("now-line").addEventListener("click", () => $("now-line").classList.toggle("open"));
function ensure(cond, msg) { if (!cond) throw new Error(msg); }
function showLayer(id) { if (!layerOn[id]) { layerOn[id] = true; document.querySelector(`.chip[data-id="${id}"]`)?.setAttribute("aria-pressed", "true"); applyVisibility(id); LAZY[id]?.(); } }

function fitTo(pts) {
  if (!pts.length) return;
  const b = new maplibregl.LngLatBounds(pts[0], pts[0]); pts.forEach((p) => b.extend(p));
  map.fitBounds(b, { padding: 90, maxZoom: 14 });
}
const pickLi = (e) => `<li><b>${e.pick ? "★ " : ""}${esc(e.title)}</b>, ${fmtDay(evStart(e))} ${fmtTime(evStart(e))} · ${esc(e.location.split(",")[0])}${e.ai?.expect ? `<div class="popup-sub">${esc(e.ai.expect)}</div>` : ""}</li>`;
async function askPicksToday() {
  ensure(S.picks.length, "The scout events file is unavailable.");
  showLayer("picks");
  const list = picksTonight();
  const now = new Date(), later = S.picks.filter((e) => evStart(e) > now).sort((a, b) => evStart(a) - evStart(b));
  if (!list.length) {
    const next = later.slice(0, 4); fitTo(next.map((e) => [e.lon, e.lat]));
    return { headline: "No scout picks left today; <em>next up</em>:", body: `<ol>${next.map(pickLi).join("")}</ol>`, evidence: ["Event scouts", "AI estimates"] };
  }
  fitTo(list.slice(0, 6).map((e) => [e.lon, e.lat]));
  const free = list.filter((e) => e.ai?.price_dkk === 0).length;
  return {
    headline: `<em>${list.length}</em> scout events on today${free ? `, ${free} free (AI estimate)` : ""}`,
    body: `<ol>${list.slice(0, 5).map(pickLi).join("")}</ol><div class="popup-sub">★ = auto-added by the scout. Ranked by scout score.</div>`,
    evidence: ["Event scouts (Songkick, Meetup, Luma, IDA, KU, venues)", "AI estimates"],
  };
}
async function askThen() {
  const w = timeWindow(), win = w || { from: Date.now(), to: Date.now() + WINDOW_S * 1000 };
  const picks = S.picks.filter((e) => onDuring(evStart(e), evEnd(e), win)).sort(rankPick);
  const demos = S.notices.filter((n) => n.haendelsestype !== "Vejarbejde" && onDuring(Date.parse(n.starttidspunkt), Date.parse(n.sluttidspunkt), win));
  const day = dayKey(new Date(win.from));
  const city = S.events.filter((e) => (e.aktivitet_start || "").slice(0, 10) <= day && (!e.aktivitet_slut || e.aktivitet_slut.slice(0, 10) >= day));
  const wx = weatherAt(win.from / 1000), from = new Date(win.from), to = new Date(win.to);
  showLayer("picks"); showLayer("happening");
  if (!askThen.quiet) fitTo([...picks.slice(0, 8).map((e) => [e.lon, e.lat]), ...demos.map((n) => centroid(n.geom)).filter(Boolean)]);
  return {
    headline: `${fmtDay(from)} ${fmtTime(from)}–${fmtTime(to)}: <em>${picks.length}</em> scout picks${demos.length ? `, <em>${demos.length}</em> demonstrations or street events` : ""}`,
    body: `<ol>${picks.slice(0, 5).map(pickLi).join("")}
      ${demos.slice(0, 2).map((n) => `<li>${n.haendelsestype === "Demonstration" ? "📣" : "🎪"} ${fmtTime(new Date(n.starttidspunkt))}: ${esc(String(n.stedfaestelse ?? "").slice(0, 70))}</li>`).join("")}
      <li>${city.length} city permits for events that day${wx ? `; weather ${Math.round(wx.temp)}°, ${wx.precip > 0.05 ? `${wx.precip.toFixed(1)} mm rain` : "dry"}, wind ${Math.round(wx.wind)} m/s` : ""}.</li></ol>
      ${w ? "" : `<div class="popup-sub">Drag the time slider to any evening this week, then ask again.</div>`}`,
    evidence: ["Event scouts", "kk.dk permits and trafikmelding", "Open-Meteo forecast"],
  };
}
async function askFree() {
  ensure(S.picks.length, "The scout events file is unavailable.");
  showLayer("picks");
  const now = Date.now(), week = now + 7 * 864e5;
  const free = S.picks.filter((e) => evEnd(e) > now && evStart(e) < week && (e.ai?.price_dkk === 0 || /\b(free|gratis)\b/i.test(e.cost)))
    .sort((a, b) => evStart(a) - evStart(b));
  ensure(free.length, "No free events found in the next 7 days.");
  fitTo(free.slice(0, 8).map((e) => [e.lon, e.lat]));
  const stated = free.filter((e) => /\b(free|gratis)\b/i.test(e.cost)).length;
  return {
    headline: `<em>${free.length}</em> free events in the next 7 days`,
    body: `<ol>${free.slice(0, 6).map(pickLi).join("")}</ol><div class="popup-sub">${stated} say "free" in the listing; ${free.length - stated} are free by AI estimate, so check the event page.</div>`,
    evidence: ["Event scouts", "AI price estimates"],
  };
}
async function askAurora() {
  ensure(S.aurora, "The NOAA Kp forecast is unavailable.");
  const { tonightMax: kp, peakT, nowKp } = S.aurora;
  const verdict = kp >= 7 ? "Good chance" : kp >= 6 ? "Possible" : kp >= 5 ? "Faint chance, low in the north" : "Unlikely";
  const now = Date.now() / 1000, h = S.weather?.hourly, dl = S.weather?.daily;
  const dark = h && dl ? h.time.map((t, k) => ({ t, c: h.cloud_cover?.[k] }))
    .filter((x) => x.c != null && x.t >= now - 1800 && (x.t < dl.sunrise[0] || (x.t > dl.sunset[0] && x.t < dl.sunrise[1]))) : [];
  const clearest = [...dark].sort((a, b) => a.c - b.c)[0];
  return {
    headline: `${verdict}: Kp up to <em>${kp.toFixed(1)}</em> around ${fmtTime(peakT)}`,
    body: `<ol><li>Kp now ${nowKp.toFixed(1)}. Copenhagen usually needs Kp 6 or more; at Kp 5 the aurora can show low on the northern horizon from a dark spot.</li>
      <li>${clearest ? `Clearest dark hour in the forecast: ${fmtTime(new Date(clearest.t * 1000))}, ${clearest.c}% cloud.` : "Cloud cover for tonight isn't available right now."}</li>
      <li>Look north, away from city lights; the coast north of the city is darker than the centre.</li></ol>`,
    evidence: ["NOAA SWPC Kp forecast", "Open-Meteo cloud cover"],
  };
}

async function askRun() {
  ensure(S.weather, "The forecast source is unavailable.");
  const h = S.weather.hourly, now = Date.now() / 1000, sunset = S.weather.daily.sunset[0], sunrise2 = S.weather.daily.sunrise[1];
  const slots = h.time.map((t, k) => ({ t, p: h.precipitation[k], pr: h.precipitation_probability?.[k] ?? 0, w: h.wind_speed_10m[k], temp: h.temperature_2m[k] }))
    .filter((s) => s.t >= now - 900 && s.t <= now + 18 * 3600);
  const daylight = (s) => s.t < sunset || s.t >= sunrise2;
  const score = (s) => s.p * 10 + s.pr / 20 + Math.max(0, s.w - 6) + (daylight(s) ? 0 : 1.5);
  const best = slots.slice(0, -1).map((s, i) => ({ s, sc: score(s) + score(slots[i + 1]) })).sort((a, b) => a.sc - b.sc)[0].s;
  const rainSoon = (S.weather.minutely_15?.precipitation || []).map((p, k) => ({ p, t: S.weather.minutely_15.time[k] })).find((x) => x.t > now && x.p > 0.1);
  showLayer("rain"); map.flyTo({ center: [12.5722, 55.7006], zoom: 13.3 });
  return {
    headline: `Best two hours: <em>${fmtTime(new Date(best.t * 1000))}–${fmtTime(new Date((best.t + 7200) * 1000))}</em>`,
    body: `<ol><li>${best.p > 0.05 ? best.p.toFixed(1) + " mm" : "Dry"}, ${Math.round(best.temp)}°, wind ${Math.round(best.w)} m/s, rain chance ${best.pr}%.</li>
      <li>${rainSoon ? `Next rain in the 15-minute forecast: around ${fmtTime(new Date(rainSoon.t * 1000))}.` : "No rain in the 15-minute forecast for the next hours."}</li>
      <li>Sunset ${fmtTime(new Date(sunset * 1000))}; daylight slots are preferred.</li></ol>`,
    evidence: ["Open-Meteo hourly + 15-min", "Radar frame " + fmtTime(new Date(S.radarFrames.at(-1)?.time * 1000 || Date.now()))],
  };
}
async function askHappening() {
  showLayer("happening");
  const today = new Date().toISOString().slice(0, 10);
  const todays = S.events.filter((e) => (e.aktivitet_start || "").slice(0, 10) <= today);
  const demos = S.notices.filter((n) => n.haendelsestype !== "Vejarbejde");
  const pts = [...todays.map((e) => e.c), ...demos.map((d) => centroid(d.geom))].filter(Boolean);
  if (pts.length) { const b = new maplibregl.LngLatBounds(pts[0], pts[0]); pts.forEach((p) => b.extend(p)); map.fitBounds(b, { padding: 90, maxZoom: 14 }); }
  return {
    headline: `<em>${todays.length}</em> events on now, <em>${demos.length}</em> demonstrations or street events coming`,
    body: `<ol>${todays.slice(0, 4).map((e) => `<li><b>${esc(e.arrangementnavn)}</b>, ${esc(e.lokation)}</li>`).join("")}
      ${demos.slice(0, 3).map((d) => `<li>${d.haendelsestype === "Demonstration" ? "📣" : "🎪"} ${fmtDay(new Date(d.starttidspunkt))} ${fmtTime(new Date(d.starttidspunkt))}: ${esc(String(d.stedfaestelse ?? "").slice(0, 70))}</li>`).join("")}</ol>`,
    evidence: ["kk.dk råden over vej", "kk.dk trafikmelding"],
  };
}
async function askDip() {
  ensure(S.baths.length && S.waterTemps.length, "Bath or water-temperature data is missing.");
  showLayer("water");
  const ranked = S.baths.map((b) => ({ ...b, w: nearestWater([b.lon, b.lat]) })).sort((a, b) => a.w.d - b.w.d);
  const b = ranked[0], w = b.w;
  const air = S.weather?.current?.temperature_2m, wind = S.weather?.current?.wind_speed_10m;
  map.flyTo({ center: [b.lon, b.lat], zoom: 14 });
  const verdict = w.temp < 6 ? "Proper winter-bathing cold" : w.temp < 12 ? "Cold, short dip" : "Swimmable";
  return {
    headline: `${verdict}: water <em>${w.temp.toFixed(1)} °C</em>`,
    body: `<ol><li>Measured at DMI gauge “${esc(w.name)}”, ${fmtTime(w.observed)}; closest bath with a gauge: <b>${esc(b.name)}</b>.</li>
      ${air != null ? `<li>Air ${air.toFixed(0)}°, wind ${wind.toFixed(0)} m/s: ${air - (wind > 6 ? 4 : 2) < 3 ? "get dressed fast after." : "comfortable for drying off."}</li>` : ""}
      ${S.marine ? `<li>Øresund waves ${S.marine.wave_height} m, sea surface ${S.marine.sea_surface_temperature} °C.</li>` : ""}
      <li>${S.baths.length} official bathing spots on the map. Water quality is not in this feed: check the bath's flag on site.</li></ol>`,
    evidence: ["DMI oceanObs", "kk.dk badesteder", "Open-Meteo Marine"],
  };
}
async function askAir() {
  ensure(S.air, "Air-quality source is unavailable.");
  showLayer("air");
  const a = airAt(Date.now() / 1000).sort((x, y) => x.aqi - y.aqi || x.no2 - y.no2), best = a[0], worst = a.at(-1);
  map.flyTo({ center: [best.lon, best.lat], zoom: 12.5 });
  return {
    headline: `Cleanest: around <em>${best.lat.toFixed(3)}, ${best.lon.toFixed(3)}</em> (AQI ${best.aqi})`,
    body: `<ol><li>Best grid cell: NO₂ ${best.no2?.toFixed(0)} µg/m³, PM2.5 ${best.pm25?.toFixed(0)} µg/m³.</li><li>Worst: AQI ${worst.aqi}, NO₂ ${worst.no2?.toFixed(0)} µg/m³.</li>
      <li>Try the ◎ Lens on "Air NO₂" to see the gradient. The model grid is coarse (≈10 km), so read it as a trend, not street level.</li></ol>`,
    evidence: ["Open-Meteo Air Quality (CAMS)", "36 grid points"],
  };
}
async function askCharge() {
  ensure(S.co2prog.length, "The electricity source is unavailable.");
  const nowT = Date.now(), up = S.co2prog.filter((r) => new Date(r.Minutes5UTC + "Z") > nowT).slice(0, 144);
  const best = up.reduce((a, b) => (b.CO2Emission < a.CO2Emission ? b : a));
  const bt = new Date(best.Minutes5UTC + "Z");
  const price = (t) => S.prices.find((p) => { const s = new Date(p.TimeUTC + "Z"); return s <= t && t - s < 15 * 60000; });
  const pNow = price(new Date()), pBest = price(bt);
  map.flyTo({ center: CPH, zoom: 13 });
  return {
    headline: `Charge at <em>${fmtTime(bt)}</em>: ${Math.round(best.CO2Emission)} g CO₂/kWh`,
    body: `<ol><li>Now: ${Math.round(S.co2.CO2Emission)} g CO₂/kWh${pNow ? `, spot ${(pNow.DayAheadPriceDKK / 1000).toFixed(2)} kr/kWh` : ""}.</li>
      <li>At ${fmtTime(bt)}: ${Math.round((1 - best.CO2Emission / S.co2.CO2Emission) * 100)}% less CO₂${pBest ? `, spot ${(pBest.DayAheadPriceDKK / 1000).toFixed(2)} kr/kWh` : ""}.</li>
      </ol>`,
    evidence: ["Energi Data Service CO2EmisProg", "DayAheadPrices DK2"],
  };
}
async function askNearestCam() {
  ensure(S.cameras.length, "No cameras loaded (they need the Cloudflare version).");
  const here = map.getCenter().toArray();
  const ranked = S.cameras.map((c) => ({ ...c, d: distKm(here, [c.lon, c.lat]) })).sort((a, b) => a.d - b.d);
  const c = ranked[0];
  showLayer("cameras"); openCamera(c);
  return {
    headline: `Live view: <em>${esc(c.title)}</em>`,
    body: `<ol><li>Nearest public camera to the middle of the map, ${c.d.toFixed(1)} km away. Pan the map and ask again.</li>
      <li>${S.cameras.length} public cameras on the map; tap any pink pin for its live image.</li></ol>`,
    evidence: [camLabel(c), c.updated ? "image " + fmtTime(new Date(c.updated)) : "live"],
  };
}
async function askFlights() {
  ensure(S.flights, "The flight snapshot is unavailable.");
  showLayer("flights");
  const c = map.getCenter().toArray();
  const air = S.flights.aircraft.filter((a) => a.alt !== "ground").map((a) => ({ ...a, d: distKm(c, [a.lon, a.lat]) })).sort((a, b) => a.d - b.d).slice(0, 3);
  ensure(air.length, "No airborne aircraft in the latest snapshot.");
  map.flyTo({ center: [air[0].lon, air[0].lat], zoom: 10.5 });
  return {
    headline: `<em>${esc(air[0].flight || air[0].reg || air[0].hex)}</em>, ${air[0].d.toFixed(0)} km away at ${air[0].alt} ft`,
    body: `<ol>${air.map((a) => `<li>${esc(a.flight || a.hex)} ${a.type ? "(" + esc(a.type) + ")" : ""}: ${a.alt} ft, ${a.d.toFixed(0)} km</li>`).join("")}</ol>
      <div class="popup-sub">${S.flights.count} aircraft within 60 km in the snapshot.</div>`,
    evidence: [`adsb.lol snapshot ${ago(new Date(S.flights.fetched))}`],
  };
}

/* ---------- boot ---------- */
function firstSymbol() { return map.getStyle().layers.find((l) => l.type === "symbol")?.id; }
function cameraIcon() {
  const s = 44, c = document.createElement("canvas"); c.width = c.height = s; const g = c.getContext("2d");
  g.fillStyle = "#ff5fa2"; g.strokeStyle = "#0b1117"; g.lineWidth = 2.5;
  g.beginPath(); g.arc(s / 2, s / 2, 19, 0, Math.PI * 2); g.fill(); g.stroke();
  g.fillStyle = "#fff"; g.fillRect(11, 16, 17, 13); g.beginPath(); g.moveTo(28, 20); g.lineTo(34, 16); g.lineTo(34, 29); g.lineTo(28, 25); g.closePath(); g.fill();
  return g.getImageData(0, 0, s, s);
}
function planeIcon() {
  const s = 48, c = document.createElement("canvas"); c.width = c.height = s; const g = c.getContext("2d");
  g.translate(s / 2, s / 2); g.fillStyle = "#ff9f6b"; g.strokeStyle = "#0b1117"; g.lineWidth = 2;
  g.beginPath(); g.moveTo(0, -20); g.lineTo(3, -6); g.lineTo(18, 2); g.lineTo(18, 6); g.lineTo(3, 2); g.lineTo(2, 13); g.lineTo(7, 17); g.lineTo(7, 20);
  g.lineTo(0, 18); g.lineTo(-7, 20); g.lineTo(-7, 17); g.lineTo(-2, 13); g.lineTo(-3, 2); g.lineTo(-18, 6); g.lineTo(-18, 2); g.lineTo(-3, -6); g.closePath(); g.stroke(); g.fill();
  return g.getImageData(0, 0, s, s);
}

renderChips(); renderAsk();
// Tapping empty map closes an open answer (popups already close themselves).
map.on("click", (e) => { if (!map.queryRenderedFeatures(e.point, { layers: popupLayers.filter((id) => map.getLayer(id)) }).length) closeAnswer(); });
map.on("load", async () => {
  // Start with the map credits folded into the ⓘ button on phones.
  if (isPhone()) document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  map.addImage("plane", planeIcon(), { pixelRatio: 2 });
  map.addImage("camera", cameraIcon(), { pixelRatio: 2 });
  // Water first (plans and baths use it), weather alongside.
  await Promise.all([loadRadar(), loadWeather(), loadAir(), loadStations(), loadWater(), loadEnergy(), loadLightning()]);
  buildSteps();
  await Promise.all([loadHappening(), loadFlights(), loadCameras(), loadPicks(), loadPlaces(), loadAurora()]);
  Object.keys(LAZY).forEach((id) => layerOn[id] && LAZY[id]());
  renderBusy(); applyTimeFilter();
  renderNow();
  // Refresh live layers every 5 minutes while the page is open.
  setInterval(() => { loadStations(); loadEnergy(); loadCameras(); }, 5 * 60000);
  // Live flights move: refresh every 20 s.
  setInterval(loadFlights, 20000); // tries the live endpoint first every time
});

$("sources-btn").addEventListener("click", () => ($("sources").hidden = !$("sources").hidden));
$("sources-close").addEventListener("click", () => ($("sources").hidden = true));
