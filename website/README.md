# Contunium website

A static page: `index.html`, `styles.css` and `script.js`. No build step and no dependencies. The script only adds the theme toggle, the mobile menu and the copy button; the page reads fine without it.

Preview it locally:

```bash
python3 -m http.server 8765 --bind 127.0.0.1   # in this folder, then open http://127.0.0.1:8765/
```

- **Fonts** are served from `fonts/` (Inter, Space Grotesk, JetBrains Mono; SIL Open Font License, see `fonts/LICENSES.txt`). The page makes no request to another site, and has no analytics and no cookies.
- **Images** in `images/` are sizes of the plugin icon (`app/plugin/.claude-plugin/icon.png`).
- **Publishing:** Cloudflare builds the site from GitHub's `main` branch with `npx wrangler deploy` in this folder (`wrangler.jsonc`). `_headers` sets the response headers (HTTPS only, no guessing file types, no framing by other sites); `.assetsignore` keeps this README and the settings off the site.
- **Numbers** on the page come from the full Opus benchmark of 2026-12-19 (`pnpm bench` in `app/`). When the benchmark is run again, update every number on the page together.
