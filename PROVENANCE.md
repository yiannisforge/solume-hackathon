# Provenance of this repository

This is the public copy of Solume's source code, published for the CoinGecko × Superteam "Long Tail" hackathon.
Solume is developed in a private repository. The history here was produced from that repository's history, commit by
commit, for publication.

**It is a filtered export, not a copy.** Three internal documents and one piece of code were left out of every commit
that contained them, so the trees of most historical commits are not identical to the development repository's, and no
commit id here matches one there. This note says exactly what was kept and what was changed, so that a reader knows
how far the dates and the authorship in `git log` can be relied on.

## What is unchanged

- **The commits.** Every commit of the development branch has its counterpart here, in the same order, with the one
  merge and its two parents. Nothing was squashed. Two commits have no counterpart because nothing of them is left to
  show: one changed only unpublished documents (see 2 below), the other only wording in the filtered files (see 3).
- **Dates.** Every commit keeps its original author date and commit date. Nothing was re-dated.
- **Content outside the filtered files.** In every commit, every file other than those listed under 2 and 3 below is
  the original's, byte for byte.
- **The latest source.** The last commit before this note was added holds exactly the files of the development
  branch's latest commit, apart from the three unpublished documents.
- **Tags.** The development repository's version tags (`v1.2` to `v1.6`) are carried over, on the counterparts of the
  commits they marked; the two annotated ones keep their message and date.
- **AI attribution.** Solume is written with an AI coding assistant (Claude, by Anthropic) under the maintainer's
  direction and review. Every `Co-Authored-By: Claude …` line is kept, and the commits the assistant authored under
  its own name keep that author.

## What was changed, and why

1. **Author and committer identity.** In every commit the maintainer's private name and e-mail address are replaced by
   the maintainer's public handle, `yiannisonchain`, with a no-reply address in GitHub's form. The handle is the name
   Solume is published under; it is not the name of the GitHub account that hosts this repository, which is the
   maintainer's own account. One person maintains Solume; the replaced identities were all that person's.
2. **Three internal documents are not published**, in any commit: `BUILD_REPORT.md` (the internal build log) and
   `badge/DEPLOY.md` and `badge/TESTING.md` (internal deployment and device-testing notes for the badge app). Some
   files still mention them by name; those references lead nowhere here. One commit of 2 December 2026 changed only
   these documents and so has no counterpart in this history.
3. **Code that used more than one Helius API key is not published**, in any commit. Between 21 October and
   6 December 2026 the development repository's Solana RPC layer could spread its requests to Helius over several API
   keys. The maintainer removed that on 6 December 2026 — Solume reads one Helius key and stays within that one
   allowance — and decided that it should not be published as part of the history either. In every commit from
   21 October 2026 onward, the files that contained it appear here in single-key form:
   - from 31 October 2026, when the key became an endpoint of the RPC pool, they are the single-key files of the
     6 December release, each commit's own later changes applied on top (the one option added to the RPC client on
     5 December appears at its own commit, not before);
   - for 21–30 October, when the key served a separate "lane", they are a single-key equivalent of that lane, written
     for this export.

   A later commit of the development branch, also of 6 December 2026, then tidied what that code had left behind:
   comments, test names and lines of the README and documentation that still spoke of several keys, and an owner
   script that still read diagnostics fields removed in October. Those changes are carried back in the same way, so
   that wording is in no commit here, and the tidying commit itself, with nothing left to change, has no counterpart.

   **For these files, the text under a date before 6 December 2026 is therefore not what was committed on that date:
   it was written on 6 December 2026.** The files are, at most (not every commit contains every one):
   `src/worker/onchain/helius.ts`, `src/worker/onchain/rpc.ts`, `src/worker/onchain/collector.ts`,
   `src/worker/live/durable.ts`, `src/worker/env.ts`, `src/worker/api/app.ts`, `src/shared/api-types.ts`,
   `src/worker/providers/chain/ui-multiplier.ts`, `src/frontend/lib/providers.ts`; their tests `tests/helius.test.ts`,
   `tests/rpc.test.ts`, `tests/onchain.test.ts`, `tests/security.test.ts`, `tests/coingecko-provider.test.ts`,
   `tests/powered-by.test.ts`; the owner script `scripts/onchain-validate.mjs`; and the configuration and text that
   described the keys: `wrangler.jsonc`, `.env.example`, `.dev.vars.example`, `README.md`, `docs/COINGECKO.md`.
   The filter added no file and removed none. Of the 101 commits replayed here, 98 contain at least one filtered
   file (every commit from the one that introduced the Helius code, on 21 October 2026, onward). In 27 of them the
   commit's own change differs from the original's; every other commit makes the same change as its original, on top
   of the filtered files.
4. **Commit messages** are the originals, except that they lost three kinds of line — links to private assistant
   sessions; the account name in the subject of the one merge commit; and, in two messages, the paragraph describing
   an unpublished document — and that three messages (31 October, 5 December and 6 December 2026) were reworded where
   they described the code in 3. The 6 December commit removed that code in the development repository; here, where
   the code never appears, it changes only the provider strip and the hero subtitle, and its message says only that.

Because of 1–4 the commit ids here differ from the development repository's, and a historical tree here cannot be
compared with one there by its hash. Where the README or a document cites a development commit id, the tags below are
its counterpart.

## Telling the hackathon work from what existed before

Solume has been public at <https://solume.fun> since 22 November 2026. Two tags, added for this export, mark the
boundaries:

| Tag | Development commit | Dated | What it marks |
|---|---|---|---|
| `pre-hackathon` | `94382fc` | 25 November 2026 | The last commit before 1 December 2026 |
| `hackathon-baseline` | `67a6404` | 2 December 2026 | The state the hackathon feature was built on |

Between the two tags are the commits of 1–2 December that are **not** part of the entry and do not use CoinGecko:
support for Meteora DLMM Pro pools, and the app and API for the Solana Breakpoint badge.

The hackathon entry — the Market Intelligence panel and CoinGecko as the token price provider — is every commit after
`hackathon-baseline`:

```sh
git log --date=iso-strict --format='%ad %h %s' hackathon-baseline..main   # the commits, with their dates
git diff --stat hackathon-baseline main                                    # every file they changed
git diff --stat pre-hackathon hackathon-baseline                           # the 1–2 December work that is not the entry
```

The filter in 3 does not move any of the entry to an earlier date. At `hackathon-baseline` the tree here differs from
the development repository's in twelve files only, all of them the Helius RPC code, its tests, its owner script, its
configuration and its README text (`src/worker/onchain/helius.ts`, `rpc.ts` and `collector.ts`,
`src/worker/live/durable.ts`, `src/worker/env.ts`, the four test files `helius`, `rpc`, `onchain` and `security`,
`scripts/onchain-validate.mjs`, `wrangler.jsonc` and `README.md`), and what differs in them is the absence of the
multi-key code and of the wording about it. None of the entry's own files exists before that tag,
and no file there mentions CoinGecko that did not already mention it in the development repository. One consequence:
`src/worker/onchain/helius.ts`, `tests/helius.test.ts` and `tests/security.test.ts`, which the development history
last changed on 6 December, do not appear in `git diff hackathon-baseline main` here, because their single-key form
is already in the earlier commits.

What the entry's commits built is described in the [README](README.md#coingecko--superteam-long-tail-hackathon) and in
[docs/COINGECKO.md](docs/COINGECKO.md).

## Licence

This repository has no open-source licence. The code is published so that it can be read, run and evaluated for the
hackathon; all rights are reserved by its author.
