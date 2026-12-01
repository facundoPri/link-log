# Install the Linklog extension

Browser view reads your open tabs through the Linklog extension. It works in desktop Chrome.

There are two ways to install it. The Chrome Web Store is the main one; the GitHub ZIP is the alternative.

- [Install from the Chrome Web Store](#install-from-the-chrome-web-store) (recommended; it updates itself)
- [Install from GitHub](#install-from-github-the-alternative) (unpacked, you update it by hand)
- [Installed both?](#installed-both)

## Install from the Chrome Web Store

1. Open the [Linklog page in the Chrome Web Store](https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo), or click **Add to Chrome** in Linklog's Browser view.
2. Click **Add to Chrome**, then **Add extension**.
3. Chrome may say **This extension is not trusted by Enhanced Safe Browsing**. This shows up when Enhanced protection is on in Chrome's Safe Browsing settings, and for a while after a developer's first release. Click **Continue to install**. The extension went through the store's review.
4. A **Connect** page opens. Read what the extension asks for and accept. Until you accept, the extension reads no tab. After you accept, it reads your tabs only while a Linklog page is open in Chrome. To undo it, click **Stop reading tabs** on the same page: the extension forgets everything it stored and asks again before reading.
5. Go back to [Linklog](https://linklog.facundopri.com) and open **Browser**. It connects on its own.

### Updates

Chrome updates store extensions by itself, usually within a day of a new version being published. When Linklog expects a version the store is still reviewing, Browser view says so. You can wait, or [update by hand from GitHub](#update-by-hand).

## Install from GitHub (the alternative)

Use this to get a version before the store has it, or if you can't use the store.

1. Open the [releases page](https://github.com/facundoPri/link-log/releases). Pick the version Linklog asks for (Browser view links it), or the latest.
2. Download the `.zip` under **Assets**.
3. Unzip it into a folder you will keep. Chrome loads the extension from that folder every time it starts, so don't delete or move it.
4. Open `chrome://extensions` and turn on **Developer mode** (top right).
5. Click **Load unpacked** and choose the unzipped folder.
6. Accept on the **Connect** page that opens, then go back to Linklog and open **Browser**.

### Update by hand

An unpacked extension never updates itself.

1. Download the new `.zip` from the [releases page](https://github.com/facundoPri/link-log/releases).
2. Unzip it over the same folder, replacing the files.
3. Open `chrome://extensions` and click **↻** on the Linklog card.
4. Reload Linklog.

## Installed both?

Keep the store one and remove the unpacked one. Chrome gives them different IDs, so both work and you would see two Linklog cards in `chrome://extensions`, each reading your tabs.

1. Open `chrome://extensions`.
2. Click **Details** on each Linklog card. The one that shows **Source: Unpacked extension** is the GitHub install; click **Remove** on that card.
3. Reload Linklog.

## Troubleshooting

- **Browser view says "Connect the Linklog extension" after installing.** Accept on the extension's **Connect** page (Linklog's **Open Connect page** button opens it again), then click **Try again**.
- **Browser view says "Update the Linklog extension".** The extension is older than this Linklog. A store install updates within a day; to update now, [update by hand](#update-by-hand) from GitHub.
- **Browser view says "Browser view needs desktop Chrome".** Open Linklog in Chrome on a desktop.
