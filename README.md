# Copenhagen Radar

A live, dark map of Copenhagen. Rain radar, air quality, harbour water, city events and demonstrations, flights, bikes, weather stations and the electricity grid on one map. Three extras:

- **Time slider:** the last two hours of real radar frames, then hourly forecast. Air and weather follow the slider.
- **Ask the city:** seven questions answered in the browser by joining the live layers (dry run window, what's on, winter dip, cleanest air, nearest bike, greenest time to charge, what's flying). Every answer lists its sources.
- **The lens:** drag a circle over the city to reveal a hidden layer: NO₂, rain or temperature.

![Copenhagen Radar](docs/1-overview.jpg)

No keys, no backend. Static files on GitHub Pages; a scheduled GitHub Action snapshots the few feeds that browsers can't call directly.

## Data sources

| Layer | Source | How |
|---|---|---|
| Rain radar | RainViewer | live in browser |
| Forecast, 15-min rain | Open-Meteo | live, Action snapshot as fallback |
| Air quality (6×6 grid) | Open-Meteo / CAMS | live, Action snapshot as fallback |
| Sea state | Open-Meteo Marine | live, Action snapshot as fallback |
| Weather stations, lightning, harbour water temperature | DMI Open Data | live |
| Events on public space, demonstrations, roadworks, harbour baths, EV chargers, toilets | Københavns Kommune WFS (wfs-kbhkort.kk.dk) | live |
| Discover | Wikipedia geosearch | live |
| Flights | adsb.lol (ODbL) | Action snapshot (no CORS) |
| Bikes | Donkey Republic GBFS | Action snapshot (no CORS) |
| CO₂ and spot price, DK2 | Energi Data Service | Action snapshot (no CORS) |
| Basemap | © OpenStreetMap contributors, © CARTO | tiles |

Everything on the map is real public data; nothing personal is published. The "for you" lines join each pin with the nearest live event and free bike.

## Run locally

```bash
node scripts/fetch-snapshots.mjs
```

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000. Open-Meteo rate-limits per IP, so after many reloads the forecast and air layers fall back to the snapshots.

## Deploy

Push to a public GitHub repo, set **Settings → Pages → Source: GitHub Actions**, and the workflow in `.github/workflows/pages.yml` deploys and refreshes snapshots every ~10 minutes.

MapLibre GL JS 4.7.1 is vendored in `vendor/` (BSD-3-Clause).
