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

## Not yet verified against the live preview

Copied from production because nothing in reach reports them; **a deploy replaces the worker's variables and cron
triggers with the file's, so these must be confirmed first**:

| Setting | In the file | How to confirm |
|---|---|---|
| Other variables (`LOG_LEVEL`, `PUBLIC_ACCESS`, `NEW_BADGE_HOURS`, `ONCHAIN_WINDOWS`, `HELIUS_LANE`, `LIVE_DEX_SCOPE`, `DEX_*`, `UNDERLYING_MARKET_DATA`, `SUPPORT_*`) | production's values | `preview:verify-live` |
| Secret names (five expected: `ADMIN_TOKEN`, `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY`, `COINGECKO_API_KEY`, `HELIUS_API_KEY_1`) | none (a deploy keeps secrets) | `preview:verify-live` prints names only |
| Rate-limit namespace ids (`1001`–`1003`; account-wide, so equal ids share counters with production) | production's | `preview:verify-live` |
| D1 id, Durable Object class, compatibility date and flags | as supplied | `preview:verify-live` |
| Durable Object migration tag (`v1-live-market`) | production's | `preview:verify-live` if reported; otherwise the deploy itself refuses a mismatch |
| Cron triggers (4) | production's | Dashboard: solume-preview, Settings, Trigger Events |
| Observability (logs on, 25 % sampling) | production's | Dashboard: Settings, Observability |
| workers.dev on, preview URLs off | on / off | Dashboard: Settings, Domains & Routes (no route or custom domain must be listed) |

No D1 migration is part of this release: `migrations/` is unchanged since the commit the preview work started from.

## PowerShell: isolated checkout, build, validate, dry run

Nothing here deploys, migrates, or touches the existing local project. Wrangler uses the login already on the
machine.

```powershell
$dir = "$env:USERPROFILE\solume-preview-deploy"
git clone --branch claude/funny-newton-g217q4 --single-branch https://github.com/yiannisforge/solume-hackathon.git $dir
Set-Location $dir
git log -1 --format="%h %s"          # must be the reviewed commit
npm ci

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
