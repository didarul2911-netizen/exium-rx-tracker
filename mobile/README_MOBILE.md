# Mobile App Setup (Android APK / iOS + PWA)

There are two ways to run **Exium Rx Tracker** on Android and iPhone:

## Option 1: Instant Installable Mobile App (PWA — Zero Build Required)
Once the server (`app.py`) is hosted online (or running on your Wi-Fi):
1. Open the app URL in **Chrome (Android)** or **Safari (iPhone)**.
2. Tap **Install App** (or **Add to Home Screen**).
3. It installs as a standalone full-screen mobile app icon with offline draft saving.

## Option 2: Native Android APK via Capacitor (Requires Node.js + Android Studio)
1. Replace `"url": "http://10.0.2.2:8090"` in `capacitor.config.json` with your deployed HTTPS server URL (for example `https://exium-rx.onrender.com`).
2. Run inside `G:\Exium\Rx Generation App\mobile`:
   ```powershell
   mkdir www -Force
   "<html><body>Loading Exium Rx...</body></html>" | Out-File www\index.html
   npm install
   npx cap add android
   npx cap sync android
   npx cap open android
   ```
3. In **Android Studio**, go to **Build → Build Bundle(s) / APK(s) → Build APK(s)** to generate a distributable `.apk` for MIOs and Managers.
