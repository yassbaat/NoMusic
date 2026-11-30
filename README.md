# NoMusic

NoMusic is a fork of [EasyBooks’ Musicless](https://github.com/ieasybooks/musicless). It reduces background music in supported browser video and audio players. The extension appears in Chrome as **Musicless**. Audio processing happens on your device; you don’t need an account or an upload.

**[Download and install NoMusic](https://yassbaat.github.io/NoMusic/)** · **[دليل التثبيت بالعربية](https://yassbaat.github.io/NoMusic/ar/)**

## Install on desktop Chrome

1. From the [NoMusic release](https://github.com/yassbaat/NoMusic/releases/tag/v1.2.0), download `musicless-1.2.0.zip`, not GitHub’s **Source code** archive. The extension ZIP contains the built scripts and runtime. The release also includes its SHA-256 checksum.
2. Extract the ZIP to a folder you can leave in place. Open `chrome://extensions` and turn on **Developer mode**.
3. Choose **Load unpacked**, then select the extracted folder that contains `manifest.json`.
4. Choose **Turn on Musicless** on the welcome page. Reload any tabs that already had a video or audio player open.

This is a manual installation, not a Chrome Web Store listing. Chrome asks for access to all sites because the extension looks for media players across websites. To uninstall, choose **Remove** on its card at `chrome://extensions`. Unpacked extensions don’t receive store updates.

## Using Musicless

Open a video and allow a moment for processing. Use the music-note button on the player to switch back to the original sound. To choose individual videos instead, turn off **Remove music by default** in the extension popup.

Some background music may remain. Protected media and unsupported audio formats cannot be processed. Audio is not uploaded or saved, but your browser may sync extension preferences.

## Development

- [Build and contribution guide](CONTRIBUTING.md)
- [Test selection and prerequisites](docs/testing.md)
- [Extension architecture](docs/how-it-works.md)
- [Publish the fork’s download page](docs/download-site.md)
- [Upstream bilingual website and local-file tool](landing/README.md)

Report fork-specific problems in [NoMusic issues](https://github.com/yassbaat/NoMusic/issues).

## License

Musicless is released under the [MIT License](LICENSE). Keep the [third-party notices](extension/THIRD_PARTY_NOTICES.txt) and accompanying license files with redistributed copies.
