# Hackathon preview: build, validate, dry run, deploy, roll back

The preview is the worker `solume-preview` (https://solume-preview.yjc-1994.workers.dev) with its own D1 database
(`solume-preview`, `6b9b8852-38e6-40e4-81b3-06236180956e`) and its own Durable Object namespace. Its configuration is
`wrangler.preview.jsonc`. Production (`wrangler.jsonc`, `npm run deploy`, `npm run db:migrate:remote`) is separate and
is not used, read or changed by anything on this page.

## How the preview configuration is selected

`vite build` writes the configuration Wrangler deploys (`dist/<worker>/wrangler.json`, pointed to by
`.wrangler/deploy/config.json`). The Cloudflare Vite plugin reads `wrangler.jsonc` unless the environment variable
`CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH` names another file (supported by the installed plugin, 1.64.0; tested).
`scripts/preview.mjs` sets it for its own build only, so `vite.config.ts` and the production scripts are unchanged.

| Command | Does |
|---|---|
| `npm run preview:check` | Validates `wrangler.preview.jsonc`. No build |
| `npm run preview:verify-live -- <file>` | Compares the live version, as Cloudflare reports it, with `wrangler.preview.jsonc`. Reads only |
| `npm run preview:build` | Type-checks, builds with the preview configuration, validates what was generated |
| `npm run preview:dry-run` | The above, then `wrangler deploy --dry-run` on the generated file. Uploads nothing |
| `npm run preview:deploy -- --confirm=solume-preview` | The above, then the deploy. Only after approval |

## What stops it (fail-closed)

The expected identity is written in `scripts/preview.mjs`, not read from the configuration, so an edited file cannot
make production pass. Both the source file and the generated file must satisfy all of it, or the run stops before
Wrangler is called:

- worker name is `solume-preview`;
- exactly one D1 database: binding `DB`, name `solume-preview`, id `6b9b8852-…`; the production id appears nowhere;
- `ENVIRONMENT` is `preview`; `EDGE_CACHE` and `BADGE_API` `off`; `TOKEN_MARKET_PROVIDER` `coingecko`;
  `MARKET_ACTIVITY` `on`; `COINGECKO_DAILY_CALLS` `18000`;
- `workers_dev` is on; no route, zone, custom domain, named environment or production host;
- Durable Object bindings are exactly `LIVE` → `LiveMarket`, with no reference to another worker;
- no binding type this project does not use (KV, R2, services, queues and so on); no secret as a plain variable;
- the generated file equals `wrangler.preview.jsonc` in name, compatibility, variables, D1, Durable Object,
  migrations, rate limiters, cron triggers, observability, workers.dev and preview-URL switches, asset routing;
- no `preview:*` script runs a D1 migration or a bare deploy. The script itself never runs one, never reads or
  writes a secret, and passes the generated file to Wrangler by name.

Tested (10 December): each of name, database id, environment, a `solume.fun` route and a Durable Object pointing at
`solume` stops the run; the correct file builds and dry-runs as `solume-preview` / `DB (solume-preview)`.

## Verified against the live preview (10 December, owner's `preview:verify-live` run on version 2495a4fa)

| Setting | Live value | In the file |
|---|---|---|
| Rate-limit namespace ids | `API_RL` 9101, `API_RL_HEAVY` 9102, `ADMIN_RL` 9103 (the first run stopped here: the file had production's 1001–1003) | corrected to 9101–9103; production keeps 1001–1003, so the two never share counters |
| Durable Object namespace | `829f99ea73454d219bb1661f653ef781`, `LIVE` → `LiveMarket` | same binding; the namespace belongs to `solume-preview` |
| Durable Object migration tag | `v1-live-market` | same: a deploy applies none |
| Secrets | the five expected names present | none in the file; a deploy keeps them |
| Current version (rollback target) | `2495a4fa-03e7-44b8-a8a6-4e3f99e3933d` | — |

Still to be read in the dashboard, because the version output does not carry them and a deploy sets them from the
file: **cron triggers** (file: production's four), **observability** (file: logs on, 25 % sampling), **workers.dev
on / preview URLs off / no route or custom domain**. After the correction above, `preview:verify-live` must be run
again and pass in full before a deploy.

No D1 migration is part of this release: `migrations/` is unchanged since the commit the preview work started from.

## Dependencies (10 December)

`npm audit` reported 17 advisories (1 critical, 6 high, 10 moderate), `npm audit --omit=dev` none. All were in
development tooling; none of the packages is in the deployed Worker or the browser bundle (checked: the Worker
bundle contains no cross-spawn, undici, ws, miniflare or minimatch code; the runtime dependencies are hono, zod
4.6.7, react, react-dom, qrcode-generator and two font packages).

| Package | Reached through | Exposure here | Now |
|---|---|---|---|
| cross-spawn 7.0.6 (critical, Windows command / argument injection) | eslint only | Lint runs with fixed arguments; Wrangler, Vite and `scripts/preview.mjs` do not use it. Not reachable from the deploy path | 7.1.2 |
| undici 7.29.1 (high) | miniflare, wrangler | Local emulator and Wrangler's own HTTPS client to Cloudflare; the advisories need a hostile server or response | 7.30.2 |
| ws 8.21.0 (high) | miniflare, Vite plugin | Local dev server sockets only | 8.23.1 |
| zod 4.6.5 (high) | a private copy inside the Vitest plugin | Test runner configuration only; the application's zod was already 4.6.7 | 4.6.6 |
| minimatch 10.2.6 (moderate) | eslint, typescript-eslint | Patterns come from this repository's own config | 11.0.12 |

Updated within the existing major versions, nothing forced, no overrides: `@cloudflare/vite-plugin` 1.64.0 → 1.72.1,
`@cloudflare/vitest-plugin` 1.4.5 → 1.11.1, `wrangler` 4.151.2 → 4.171.0, `eslint` 10.13.0 → 10.16.0,
`typescript-eslint` 8.71.2 → 8.75.0; `package.json` now requires at least these. Both audits report 0. 971 tests,
build, bundle checks and the preview dry run pass on them.

`scripts/preview.mjs` starts three programs, each as `node <file inside node_modules> <fixed arguments>` without a
shell, so nothing typed or read can become a command or an extra argument. The only computed argument is the
generated configuration's path, passed as one argument and refused unless it lies inside `dist/`. Arguments given to
the script are compared with fixed strings or used as a file to read; none is passed on.

Install scripts: only `workerd` and `esbuild` have one (`node install.js`). Each checks that the platform binary
delivered as an optional package is present and runs, and falls back to fetching the same pinned version from the
npm registry if it is not. Newer npm versions ask before running install scripts; approving these two is expected,
and if they are not run the binaries are normally still there through the optional packages (the build would fail
visibly, not silently, if not). `package-lock.json` pins every package by version and integrity hash and `npm ci`
installs exactly that.

## PowerShell: isolated checkout, build, validate, dry run

Nothing here deploys, migrates, or touches the existing local project. Wrangler uses the login already on the
machine.

```powershell
$dir = "$env:USERPROFILE\solume-preview-deploy"
git clone --branch claude/funny-newton-g217q4 --single-branch https://github.com/yiannisforge/solume-hackathon.git $dir
Set-Location $dir
git log -1 --format="%h %s"          # must be the reviewed commit
npm ci
npm audit                            # expect: found 0 vulnerabilities

npx wrangler whoami
npx wrangler deployments list --name solume-preview      # current version should be 2495a4fa-…
npx wrangler versions view 2495a4fa-03e7-44b8-a8a6-4e3f99e3933d --name solume-preview --json | Out-File -Encoding utf8 live-version.json
npm run preview:verify-live -- live-version.json

npm run preview:dry-run
```

`live-version.json` holds variable values and secret names, never secret values; it is git-ignored. If
`verify-live` stops, send its output: the file is corrected to match the live worker, not the other way round.

## Deploy and roll back (after approval only)

```powershell
npm run preview:deploy -- --confirm=solume-preview
npx wrangler deployments list --name solume-preview      # note the new version id

# roll back
npx wrangler rollback 2495a4fa-03e7-44b8-a8a6-4e3f99e3933d --name solume-preview
```

A rollback restores the previous code and variables within seconds. Stored state needs no undoing (see
`COINGECKO_BUDGET_REVIEW.md`, section 9). Live validation: `scripts/preview-monitor.mjs` (section 10 there).

`npm run check` and `npm run build` build for production and leave `.wrangler/deploy/config.json` pointing at the
production configuration; the preview commands always rebuild first and name the generated file, so the order in
which they are run does not matter. Never run a bare `wrangler deploy` in this checkout.
