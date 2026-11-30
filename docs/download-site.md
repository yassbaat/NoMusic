# Publish the NoMusic download site

The fork’s GitHub Pages site is a static download and installation guide. Its source is `docs/site/` on `main`. The `gh-pages` branch contains only that directory, not the extension, the upstream website, or the release ZIP. No build tools, credentials or model downloads are needed to preview the guide:

```sh
python3 -m http.server 8842 --directory docs/site
```

Open `http://localhost:8842/` or `http://localhost:8842/ar/`. With the pinned browser test dependencies installed (`npm ci --prefix tests`), run `node tests/download-site.mjs` to check both languages under the `/NoMusic/` subpath. Pass the public site URL with its trailing slash to run the same checks live.

## Release order

1. Build the Chromium package using `./scripts/package.sh`, verify the manifest version, then load the extracted package in a clean browser profile. Check the first-run flow and playback before publication.
2. Attach the tested `musicless-<version>.zip` and `SHA256SUMS` to the fork’s GitHub release. GitHub’s automatically generated source archives cannot be loaded as the extension.
3. Update the versioned links in both `docs/site/index.html` and `docs/site/ar/index.html` and in the root README. Verify the public download against the release checksum.
4. Commit the page changes and push `main` to the fork. In a checkout with a remote named `nomusic` pointing to `https://github.com/yassbaat/NoMusic.git`, update the Pages branch with:

   ```sh
   git subtree push --prefix docs/site nomusic gh-pages
   ```

5. GitHub Pages must serve the root of `gh-pages`. Verify the [English page](https://yassbaat.github.io/NoMusic/), [Arabic page](https://yassbaat.github.io/NoMusic/ar/) and their release links after deployment. To roll back the page, revert the page change on `main` and repeat the subtree push.

The inherited `landing/` tooling and Cloudflare deployment target belong to the upstream site. Neither is used to deploy the fork’s guide.
