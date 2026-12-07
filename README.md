# Exium Rx Tracker (Webapp & Mobile PWA)

Daily **Exium (EXM & EMP)** prescription entry, Regional Head approval, and Zonal / Divisional hierarchy reporting portal built from **Updated FF List** (`1,869` territories, `252` regions, `35` zones, `7` divisions) and **Market Mapping** (`78,490` doctors, `64,976` Exium-mapped across `EMP` & `EXM`).

## Public Web & Mobile Access
- **GitHub Pages Public Portal:** `https://didarul2911-netizen.github.io/exium-rx-tracker/`
- **Permanent Cloud Data Store (Choose Either Option):**
  1. **Google Sheets Cloud Backend (2-Minute Setup — Free):**
     - Create a Google Sheet, open **Extensions -> Apps Script**, paste [`Google_Apps_Script_Backend.js`](Google_Apps_Script_Backend.js), and click **Deploy -> New deployment -> Web app** (*Execute as: Me*, *Who has access: Anyone*).
     - Open the portal's **National Overview** (password: `Exium MUPS`), paste the Web App URL into **Cloud Database Sync**, and click **Save & Test** (or set `EXIUM_DEFAULT_CLOUD_URL` before running `python scripts/build_pages.py` so every MIO & Manager device syncs automatically).
  2. **Render + PostgreSQL (`render.yaml` Blueprint):**
     - Connect this repo on Render using [`render.yaml`](render.yaml). It provisions a Python web service + managed PostgreSQL database and auto-seeds all `1,869` territories and `78,490` doctors from `data/seed_master.json.gz`.

## Role Workflows
- **Sr. / MIO (`1,869` Territories):** Mobile-first daily Rx entry with 1-tap `+`/`-` steppers, instant search, Exium `EMP`/`EXM` doctor category badges, `Copy Prev`, offline draft saving, and history.
- **Regional Head (`252` Regions):** 1-tap **Approve All** per MIO (or batch approve all pending MIOs), inline Rx editing + adding missing doctors before approval, and Region reports + Excel export.
- **Zonal Head (`35` Zones):** Strictly read-only Zone overview, Regional Head & MIO reports, doctor-wise Exium Rx breakdown, and Excel export.
- **Divisional Head (`7` Divisions):** Strictly read-only Division-wide drilldown across Zones, Regional Heads, MIOs, and Doctors + Excel export.

## Local Desktop + Mobile on Wi-Fi
1. Double-click `Start_Rx_App.bat` (or run `python app.py`).
2. Open `http://localhost:8090` on desktop, or open the **Mobile Wi-Fi URL** printed in the console on your phone and tap **Install App** / **Add to Home Screen**.

## Updating Master Data After Excel Updates
Replace `Market Mapping/Market Mapping.xlsx` or `data/Updated FF List.xlsx` and run:
```powershell
python scripts/build_db.py
python scripts/build_pages.py
```
`build_db.py` performs a safe non-destructive upsert preserving existing Rx entries, and `build_pages.py` refreshes `data/seed_master.json.gz` and the `docs/` GitHub Pages bundle.
