# Repository visuals

- `../readme-demo.gif`: a 10-second, looping terminal illustration. It shows
  `ay claude` confirming a folder-trust prompt automatically, followed by
  `ay ls` in a second terminal. All output, paths, and process IDs are synthetic;
  the generator never starts an agent or reads the fleet.
- `../social-preview.png`: a 1280 × 640 social card with the repository description.

To regenerate both assets from the repository root (requires the development
dependencies, Playwright Chromium, and `ffmpeg`):

```sh
node docs/visuals/generate.mjs
```

To enable the GitHub social preview, upload `docs/social-preview.png` in the
repository's **Settings → General → Social preview → Edit → Upload an image**.
Committing the PNG does not configure the repository setting.
