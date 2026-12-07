# Plany — Automated store releases

Pushing a version tag (`v6.11.0`) makes GitHub Actions build both apps and upload them:

| App | Built on | Goes to |
|---|---|---|
| Android | ubuntu runner, signed AAB | Google Play **internal testing** |
| iOS | macOS 26 runner (Xcode 26), per-run distribution certificate | **TestFlight** |

From there you promote a build to production in Play Console / App Store Connect yourself.
Workflow: `.github/workflows/mobile-release.yml`. Runs and downloadable builds: https://github.com/johnwaug-hub/plany/actions

## Shipping a version (every release)

```powershell
npm run version:set 6.11.0     # bumps web + Android + iOS versions, rebuilds app.js
# add the README changelog entry
npm run release                # tests -> firebase deploy hosting -> commit -> tag v6.11.0 -> push
```

`npm run release` is the old `firebase deploy` plus the tag. The tag push starts the store builds.
Store build numbers come from the version: 6.11.0 → 61100 (Android versionCode / iOS build).
The workflow refuses to run if the tag doesn't match `public/manifest.json`.

You can also start a build without a new tag: **Actions → Mobile release → Run workflow** (choose android / ios / both).

---

## One-time setup

All keys go into **GitHub → johnwaug-hub/plany → Settings → Secrets and variables → Actions**, never into the repo or a Claude project.
`.gitignore` already blocks `*.jks`, `*.keystore`, `*.p8`, `*.p12` and Play service-account JSON.

To turn a file into a base64 secret value on Windows (PowerShell), this copies it to the clipboard:
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\file")) | Set-Clipboard
```

### iOS (Apple)

1. **Register the bundle ID.** developer.apple.com → Certificates, IDs & Profiles → Identifiers → **+** → App IDs → App → Bundle ID (explicit) `work.plany.app`.
2. **Create the app record.** appstoreconnect.apple.com → Apps → **+** New App → iOS, name *Plany*, bundle ID `work.plany.app`, SKU `plany`.
3. **Create an API key.** App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys → **+**. Access: **Admin** (needed so Xcode on the build machine can create the distribution certificate and profile itself; no certificates to manage by hand). Download the `.p8`. It can only be downloaded once.
4. **Add secrets:**

   | Secret | Value |
   |---|---|
   | `APPLE_TEAM_ID` | 10-character Team ID (developer.apple.com → Membership details) |
   | `ASC_KEY_ID` | Key ID shown next to the key |
   | `ASC_ISSUER_ID` | Issuer ID shown above the keys list |
   | `ASC_KEY_P8_BASE64` | the full text of the `AuthKey_XXXX.p8` file (base64 of it also works) |

5. Signing needs no Mac, iPhone or certificate file: each run uses the API key to create a temporary Apple Distribution certificate and App Store profile (`scripts/ios-signing.py`), then revokes and deletes them when it finishes.
6. After the first upload, TestFlight → add yourself as an internal tester. Builds are available about 10–15 minutes after the workflow finishes.

### Android (Google Play)

1. **Upload keystore.** If you already built a signed AAB in Android Studio, use that `.jks` and its alias/passwords. Otherwise create one (keep the file and passwords somewhere permanent, outside C:\Plany):
   ```powershell
   & "C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe" -genkeypair -v -keystore C:\Keys\plany-upload.jks -alias plany-upload -keyalg RSA -keysize 2048 -validity 10000
   ```
2. **Add secrets:** `ANDROID_KEYSTORE_BASE64` (base64 of the .jks), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
3. **Create the app in Play Console** (package `work.plany.app`) if it isn't there yet.
4. **First upload is manual.** Google's API can't upload to an app until one bundle has been uploaded by hand: run the workflow once (Run workflow → android). The Play upload step will fail, but the run's **Artifacts** section has the signed `.aab`. Upload it in Play Console → Testing → Internal testing → Create release. Accept **Play App Signing** when asked.
5. **Service account for uploads.**
   - console.cloud.google.com → pick or create a project → IAM & Admin → Service accounts → Create (`plany-play-upload`), no project roles → Keys → Add key → JSON.
   - Play Console → Users and permissions → Invite new users → the service account's email → App permissions: **Plany** only → **Release apps to testing tracks** (plus *Release to production* only if you want that later).
   - Secret `PLAY_SERVICE_ACCOUNT_JSON` = the JSON file's full text (not base64). Then delete the downloaded JSON from your PC.
6. **Release status.** Until the app has passed its first Play review, uploads must be drafts, which is the default. You click *Roll out* in Play Console. Once it's approved for internal testing, add a repository **variable** (Variables tab, not Secrets) `PLAY_RELEASE_STATUS` = `completed`, and new builds go live to internal testers automatically.

### Local native builds (optional)

- Android release from your PC: create `android\key.properties` (gitignored):
  ```
  storeFile=C:/Keys/plany-upload.jks
  storePassword=...
  keyAlias=plany-upload
  keyPassword=...
  ```
- iOS needs a Mac. CI covers it otherwise.
