# Travel Directory

Android app (Capacitor) for planning trips with AI.

- The traveler says where they want to go; AI (Claude) suggests a day-by-day plan they can revise and approve.
- Approved trips are saved as `trips.json` in a **Travel Directory** folder in the user's Google Drive. Tickets and photos are uploaded to the same folder.
- AI reads a ticket/booking (PDF or image) and can add it to the itinerary.
- The itinerary can be sent to Google Calendar. Stops are shown on a map (OpenStreetMap) with an "Open in Google Maps" link.
- Chat answers questions about the user's own trips.

The app needs no hosting. Only the AI proxy in `api/` runs online: an Azure Function that reads the Anthropic API key from Key Vault, so the key is never inside the APK. It accepts only requests that carry a valid Google token issued to this app's OAuth clients.

## Layout

| Path | What |
|---|---|
| `src/` | Web app (vanilla JS + Vite) that Capacitor wraps |
| `src/google.js` | Google sign-in, Drive and Calendar |
| `src/ai.js` | Calls to the AI proxy |
| `api/` | Azure Function: `POST /api/plan`, `/api/extract`, `/api/chat` |
| `android/` | Capacitor Android project |

## Setup

### 1. Google Cloud (sign-in, Drive, Calendar)

1. Open https://console.cloud.google.com and create a project.
2. **APIs & Services → Library**: enable **Google Drive API** and **Google Calendar API**.
3. **Google Auth Platform → Branding / Audience**: user type **External**, publishing status **Testing**, and add your Gmail under **Test users**.
4. **Data access → Add scopes**: `.../auth/drive.file` and `.../auth/calendar.events`.
5. **Clients → Create client → Web application**. Add `http://localhost:5173` under *Authorized JavaScript origins* (for browser testing). Copy the client ID.
6. **Clients → Create client → Android**. Package name `com.khurshedul.traveldirectory`, SHA-1 of your signing key. For the debug build on this PC:
   ```
   keytool -list -v -keystore %USERPROFILE%\.android\debug.keystore -storepass android
   ```
   A release/Play Store build needs another Android client with the release key's SHA-1 (and Play App Signing's SHA-1).

### 2. Azure (AI proxy)

Region: use one your subscription allows (e.g. Central India).

1. **Key Vault** → Secrets → Generate/Import: name `anthropic-api-key`, value = an API key from https://console.anthropic.com (Settings → API keys).
2. **Function App** → Create → **Flex Consumption**, runtime **Node.js 22**.
3. Function App → **Identity** → System assigned → **On**.
4. Key Vault → **Access control (IAM)** → Add role assignment → **Key Vault Secrets User** → the Function App's identity.
5. Function App → **Environment variables** → add:
   - `ANTHROPIC_API_KEY` = `@Microsoft.KeyVault(SecretUri=https://<your-vault>.vault.azure.net/secrets/anthropic-api-key/)`
   - `GOOGLE_CLIENT_IDS` = `<web client id>,<android client id>`
6. Leave the Function App's **CORS** list empty; the function sends its own CORS headers.
7. Deploy (needs [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local)):
   ```
   cd api
   npm install
   func azure functionapp publish <function-app-name>
   ```

The proxy uses `claude-opus-5-5`. Chat has server-side refusal fallback turned on.

### 3. App config

Copy `.env.example` to `.env` and fill in:

```
VITE_GOOGLE_WEB_CLIENT_ID=<web client id>
VITE_AI_URL=https://<function-app-name>.azurewebsites.net/api
```

### 4. Build

```
npm install
npm run android
cd android
gradlew assembleDebug
```

The APK is `android/app/build/outputs/apk/debug/app-debug.apk`. This PC only has JDK 25; the Capacitor 9 template (Gradle 9.8.2, AGP 9.4.1) builds with it. Set `JAVA_HOME` to Android Studio's `jbr` folder.

Browser testing: `npm run dev` and open http://localhost:5173.

## Play Store later

Drive (`drive.file`) is a non-sensitive scope, but Calendar (`calendar.events`) is sensitive: before publishing, the Google consent screen must be verified (privacy policy URL, app homepage, demo video). In **Testing** status only listed test users (up to 100) can sign in, and their sign-in expires every 7 days.
