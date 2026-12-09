# ThimbleDB public site

The site is a static Astro build. Repository Markdown under `../docs` and
`../blog`, `../CHANGELOG.md`, and the checked-in logo remain the content sources.

## Blog articles

Add articles to `../blog` with `title`, `description`, and `publishedAt` YAML
frontmatter. Use a lowercase kebab-case Markdown filename and an ISO publication
date. Include one H1 matching the title so the source remains readable on GitHub.
Titles must be at most 65 characters; descriptions must be 50 to 170 characters.

`../blog/enterprise-storefront-cache.md` renders at
`/blog/enterprise-storefront-cache/`. The blog index, search index, sitemap, and
`llms.txt` discovery files include articles from the same content collection.
Repository-relative documentation and article links resolve to website routes.

## Local development

Use a patched, maintained Node LTS release, at least 22.23.4. This is the
locked Astro version's development requirement, not the published ThimbleDB
library's Node runtime floor. See [Node requirements](../docs/DEVELOPMENT.md#node-requirements).

From the repository root:

```powershell
npm --prefix site ci
npm run site:dev
```

Open `http://localhost:4321`.

Use the lockfile rather than an older installed `node_modules` graph when
checking compatibility. No global Node installation change is required.

## Production build

```powershell
npm run site:build
npm run site:preview
```

## Cloudflare deployment

Deployment uses the existing `thimbledb-redirect` Worker so the current
custom-domain bindings remain in place while its redirect response is replaced
by static Workers Assets.

Validate the Cloudflare package without uploading:

```powershell
npm run site:deploy:check
```

Deploy after the protected branch and site review are approved:

```powershell
npm run site:deploy
```
