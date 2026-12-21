# Travel Directory

Android app (Capacitor) for travel documents and trips.

- **Docs**: passport, visa, NID, tickets and hotel bookings (photo or PDF) are uploaded to a **Travel Directory** folder in the user's Google Drive. Category filter, search, AI reading (number, holder, expiry, travel date) and an expiry reminder in Google Calendar 30 days before.
- **Trips**: plan by chatting with AI (Cloudflare Workers AI, free tier) and approve, or create a trip yourself and add stops. Stops are shown on a map (OpenStreetMap; typed places are located with Nominatim) and can be sent to Google Calendar. Tickets and hotels from Docs can be added to a trip.
- **Chat**: questions about the user's own trips and documents.
- Data lives in the user's Drive as `docs.json` and `trips.json`.

The app needs no hosting. Only the AI proxy in `worker/` runs online: a Cloudflare Worker that calls Workers AI through its binding, so there is no AI key at all, in the APK or anywhere else. It accepts only requests that carry a valid Google token issued to this app's OAuth clients. `api/` is the earlier Azure OpenAI version of the same proxy.

## Layout

| Path | What |
|---|---|
| `src/` | Web app (vanilla JS + Vite) that Capacitor wraps |
| `src/google.js` | Google sign-in, Drive and Calendar |
| `src/ai.js` | Calls to the AI proxy |
| `worker/` | Cloudflare Worker: `POST /api/plan`, `/api/extract`, `/api/chat` |
| `api/` | Same API as an Azure Function with Azure OpenAI (paid alternative) |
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

### 2. Cloudflare (AI proxy, free)

Models: `@cf/openai/gpt-oss-120b` (reasoning effort low) for plans, chat and PDFs (PDFs are turned into text with `env.AI.toMarkdown`), `@cf/meta/llama-4-scout-17b-16e-instruct` for photos. The Workers Free plan includes 10,000 neurons a day (reset 00:00 UTC); after that, AI requests fail until the next day and the app says so.

1. `npx wrangler login` (a free Cloudflare account; the account needs a workers.dev subdomain).
2. Put your web and Android client IDs in `GOOGLE_CLIENT_IDS` in `worker/wrangler.jsonc`. CORS allows `https://localhost` (the Android app) and `http://localhost:5173` (browser testing).
3. `cd worker` and `npx wrangler deploy`.

Current deployment: `https://travel-directory-ai.e4browser.workers.dev/api`.

### 2b. Azure (paid alternative)

Region: use one your subscription allows (e.g. Central India).

1. **Azure OpenAI** resource with a `gpt-4.1-mini` deployment. Its endpoint and key are kept in **Key Vault** as secrets `AI--Endpoint` and `AI--ApiKey` (the same ones ClinicalDocs uses in `myclinicalvault`).
2. **Function App** → Create → **Flex Consumption**, runtime **Node.js 22**.
3. Function App → **Identity** → System assigned → **On**.
4. Give that identity read access to the vault's secrets. `myclinicalvault` uses access policies: Key Vault → **Access policies** → Create → Secret permissions **Get** → the Function App. (A vault using Azure RBAC instead: **Access control (IAM)** → **Key Vault Secrets User**.)
5. Function App → **Environment variables** → add:
   - `AZURE_OPENAI_ENDPOINT` = `@Microsoft.KeyVault(SecretUri=https://<your-vault>.vault.azure.net/secrets/AI--Endpoint/)`
   - `AZURE_OPENAI_API_KEY` = `@Microsoft.KeyVault(SecretUri=https://<your-vault>.vault.azure.net/secrets/AI--ApiKey/)`
   - `GOOGLE_CLIENT_IDS` = `<web client id>,<android client id>`
6. Function App → **CORS** → allowed origins `https://localhost` (the Android app) and `http://localhost:5173` (browser testing). The Functions host answers CORS itself, so the code sends no CORS headers.
7. Deploy: zip `host.json`, `package.json`, `src/` and `node_modules/` from `api/` (after `npm install --omit=dev`) and run
   ```
   az functionapp deployment source config-zip -g <resource-group> -n <function-app-name> --src api-deploy.zip
   ```

Current deployment: Function App `travel-directory-ai-kb` (resource group `AIRG`, Central India, Flex Consumption), URL `https://travel-directory-ai-kb.azurewebsites.net/api`.

The proxy uses the `gpt-4.1-mini` deployment (API version `2025-04-01-preview`) with structured outputs for plans and documents.

### 3. App config

Copy `.env.example` to `.env` and fill in:

```
VITE_GOOGLE_WEB_CLIENT_ID=<web client id>
VITE_AI_URL=https://travel-directory-ai.<your-subdomain>.workers.dev/api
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
