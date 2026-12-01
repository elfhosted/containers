# AIOStreams (ElfHosted build)

Upstream: **[Viren070/AIOStreams](https://github.com/Viren070/AIOStreams)** — licensed
**AGPL-3.0-only** as of v2.34.0.

This directory holds ElfHosted's modifications to that project, published so that
users of our hosted instances can obtain the corresponding source of the version
they are interacting with.

## What is here

- `Dockerfile` — the build. It clones upstream at the `VERSION` build arg and
  applies every patch below, in filename order, before building.
- `patches/*.patch` — our modifications, as unified diffs against that upstream
  tag. These are the complete set: the image contains no other changes to
  upstream's source.

## Reproducing the build

```sh
docker build --build-arg VERSION=v2.36.0 -f apps/aiostreams/Dockerfile .
```

The cloner stage runs each patch with `git apply` and `set -e`, so any patch that
fails to apply aborts the build rather than silently shipping without it.

## Configuration

The patches add settings under `builtins.*` and a small number of environment
variables. All of them default to off or empty: an unconfigured build behaves as
upstream does. Endpoints are supplied whole via configuration rather than
constructed in code, so no deployment-specific URLs appear in the source.

One exception: `patches/54-newznab-health-proxy-removed.patch` removes the
Newznab preset's health proxy option in every build. It carries the same change
merged upstream, and goes once an upstream release includes it. Configs saved
with the option keep the stored value, which is ignored.

| Variable | Effect |
|---|---|
| `INDEXER_EGRESS_PROXY` | An `http://` or `https://` forward proxy URL (optional `user:password@` and port; no path, query or fragment). When set, every Newznab API call and every NZB this process grabs itself is sent through it, in place of the forwarding endpoints, `REPLAY_BYPASS_HOSTS`, `BUILTIN_NAB_HTTP_PROXY` and `ADDON_PROXY`. Loopback, private (including names that resolve to private addresses), single-label and cluster-local destinations keep their usual route. An invalid value is logged once (without the value) and ignored. See `patches/49-indexer-egress-proxy.patch`. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_URL` | An http(s) release blocklist URL subscribed to at start-up, as if added on the Blocklists page. Created once (an existing subscription to the same URL is taken over, never duplicated), brought in line with the settings below on every start, and removed when the variable is cleared. A subscription paused on the Blocklists page stays paused: start-up does not fetch it. Only this exact URL is let through the private-address guards (the fetcher's address check and the connection guard); other paths on its host, and redirects from it, stay refused when private addresses are disallowed. `RELEASE_HEALTH_REPORT_URL` and `RETENTION_RELAY_URL` are scoped the same way. Backbone-scoped verdicts from it apply only once the instance knows its backbones: from its own Usenet providers, or else from the Usenet hosts a usenet-capable StremThru store account (an API-key store, or StremThru Newz by URL and token) reports for the requesting user. Those gateway hosts scope the subscribed list only; every other list is judged exactly as upstream judges it. That account is asked only when scoping is on and the subscribed list has an enabled, filtering (`full` or `corroborate`), backbone-scoped Usenet verdict for one of the results; a failed lookup is not retried for a minute. With neither, only unscoped verdicts apply. See `patches/56-release-blocklist-subscription.patch`. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_TRUST` | `full`, `corroborate` or `observe` (default). `observe` stores and counts the list without filtering anything. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_REFRESH` | Seconds between fetches of the subscribed list, 60 to 2592000 (default 3600). |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_NAME` | Name shown for it on the Blocklists page (default `Release health source`). |
| `RELEASE_HEALTH_REPORT_URL` | An http(s) endpoint that receives, as JSON observations, what the built-in Usenet engine proved about a release: release keys only (`wd1`/`nh1`), never a title, URL or NZB. A verdict is sent only with first-hand evidence from that job: `missing` with the hosts of the providers that answered 430 for an article live, to a BODY fetch or an availability-census STAT (every provider asked answered 430, none merely unreachable, never a cached miss), for a post whose `<file>` elements are all dated and at least two days old (judged by the newest, before any per-article files are merged), whether the failure came at import, from the availability census, at playback open or later during playback (after playback opens, once per post, counted only once a `missing` verdict was accepted); `defect` (`encrypted`) for an encrypted archive with no password supplied. Every play that resolves a search result to its post (whatever happens next: a cached entry, an earlier failure, a blocklisted post, or any import outcome), every built-in Usenet resolve and stream open that carries a search key, and every NZB handed to a StremThru store with a search-time key, is sent as a pairing of the keys only, once per key set. Every report, pairing included, is sent only after the post's message-ids are checked and found canonical; where they cannot be checked, nothing is sent. See `patches/57-release-health-reports.patch`. |
| `RETENTION_RELAY_URL` | Base URL of a retention relay (`/check`, then `/signal` for keys it wants). A post's message-ids are offered for a provider host in `RETENTION_RELAY_HOSTS` once the built-in engine has read every one of them in full from that host (playback, inspection or the census's calibration probe), or, with `repair`, when that host itself answered one of them 430 live (to a BODY fetch, a census STAT, or the census's BODY calibration probe) on a post whose newest file is at least two days old, even if another provider then served the article. A request the relay did not answer with a 2xx is made again on the next read or miss; once answered, it is not repeated. Works without `RELEASE_HEALTH_REPORT_URL`. |
| `RETENTION_RELAY_HOSTS` | Comma-separated provider hostnames for `RETENTION_RELAY_URL`. Empty sends nothing. Posts being counted hold at most 500,000 message-ids between them (the oldest go first), are released once every listed host has answered its keep signal (a later live miss on such a post can still ask for a repair; it is not kept again within six hours), and are dropped after six hours without a read. |

`SECRET_KEY` in the Dockerfile is a placeholder to let the smoke test start the
app. **It is not a usable key.** Any deployment must supply its own — it encrypts
stored configuration and the tokens embedded in install URLs.
