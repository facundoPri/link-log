# Linklog for Android

Android 10+ with a current Android System WebView. Open Linklog and sign in with email and password. From any app that shares plain text, choose **Share → Linklog**, review the URLs, add optional comma-separated tags and tap **Save**. Long-press an ordinary web link to share it out again.

## How it works

The library is the production mobile UI at https://linklog.facundopri.com. It keeps search, tag filters, lenses, link details and account settings in sync with the site. External pages open in Android. WebView has its own login, with no file or content access and no JavaScript bridge. Google and email links can finish in another browser, which does not share this session. Use the account's password or set one through **Forgot password**.

Android registers ACTION_SEND in the manifest. Capture reads text from the intent, without opening attachments or reading the clipboard. It sends only the reviewed links and tags after confirmation, using the WebView session for a fixed HTTPS POST to /api/import. Redirects are disabled. On 401, sign in and tap the review button to resume. A successful save opens the updated library. There is no offline queue. The desktop Browser extension is not part of Android.

Keep capture aligned with src/url.ts, src/api.ts and worker/routes/links.ts. The server owns normalization, quotas, duplicate handling and extraction. The app has a separate Gradle build, with no change to Bun or Cloudflare deployments.

## Build and verify

Use JDK 21 and Android SDK platform 37.1 with build tools 36.0.0. Set ANDROID_HOME and run from apps/android.

```sh
./gradlew testDebugUnitTest assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT https://example.org/ -p dev.linklog.app
```

Robolectric tests use mock HTTP responses. On a device, cancel once, share again, save to a test account and search by domain and tag. Repeat the save to check duplicate handling. Also check Back from link details and a share while signed out. Use assembleRelease and sign the unsigned APK separately for distribution.
