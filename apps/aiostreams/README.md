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
- `engine-patches/*.patch`: the same for
  [AIOStreams/engine](https://github.com/AIOStreams/engine) (also AGPL-3.0), the
  program that streams Usenet. The image builds the engine from that source, at
  the tag the AIOStreams release pins as `ENGINE_VERSION` in its Dockerfile.

## Reproducing the build

```sh
docker build --build-arg VERSION=v2.39.5 -f apps/aiostreams/Dockerfile .
```

The cloner stage runs each patch with `git apply` and `set -e`, so any patch that
fails to apply aborts the build rather than silently shipping without it.

### What the engine patches change

- `01-ask-again-for-refused-articles.patch`: a server's `430 No such article.`
  can also mean an article it holds isn't ready to send yet. When no provider
  served the article, the ones that answered so are asked again after one second
  and once more two seconds later, before it counts as missing. Any other
  refusal counts at once, as upstream. Once a provider was asked again in vain
  for eight articles within 30 seconds, its further refusals count at once too,
  so a post that is gone still fails quickly.

## Configuration

The patches add settings under `builtins.*` and a small number of environment
variables. All of them default to off or empty: an unconfigured build behaves as
upstream does. Endpoints are supplied whole via configuration rather than
constructed in code, so no deployment-specific URLs appear in the source.

| Variable | Effect |
|---|---|
| `INDEXER_EGRESS_PROXY` | An `http://` or `https://` forward proxy URL (optional `user:password@` and port; no path, query or fragment). When set, every Newznab API call and every NZB this process grabs itself is sent through it, in place of the forwarding endpoints, `REPLAY_BYPASS_HOSTS`, `BUILTIN_NAB_HTTP_PROXY` and `ADDON_PROXY`. Loopback, private (including names that resolve to private addresses), single-label and cluster-local destinations keep their usual route. Through the proxy, an `https://` destination is tunnelled and an `http://` destination is requested from the proxy in absolute form, whichever scheme the proxy itself uses. An invalid value is logged once (without the value) and ignored. See `patches/49-indexer-egress-proxy.patch`. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_URL` | An http(s) release blocklist URL subscribed to at start-up, as if added on the Blocklists page. Created once (an existing subscription to the same URL is taken over, never duplicated), brought in line with the settings below on every start, and removed when the variable is cleared. A subscription paused on the Blocklists page stays paused: start-up does not fetch it. Only this exact URL is let through the private-address guards (the fetcher's address check and the connection guard); other paths on its host, and redirects from it, stay refused when private addresses are disallowed. `RELEASE_HEALTH_REPORT_URL`, `RELEASE_HEALTH_LOOKUP_URL` and `RETENTION_RELAY_URL` are scoped the same way. Backbone-scoped verdicts from it apply only once the instance knows its backbones: from its own Usenet providers, or else from the Usenet hosts a usenet-capable StremThru store account (an API-key store, or StremThru Newz by URL and token) reports for the requesting user. Those gateway hosts scope the subscribed list only; every other list is judged exactly as upstream judges it. That account is asked only when scoping is on and the subscribed list has an enabled, filtering (`full` or `corroborate`), backbone-scoped Usenet verdict for one of the results; a failed lookup is not retried for a minute. With neither, only unscoped verdicts apply. See `patches/56-release-blocklist-subscription.patch`. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_TRUST` | `full`, `corroborate` or `observe` (default). `observe` stores and counts the list without filtering anything. |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_REFRESH` | Seconds between fetches of the subscribed list, 60 to 2592000 (default 3600). |
| `RELEASE_BLOCKLIST_SUBSCRIPTION_NAME` | Name shown for it on the Blocklists page (default `Release health source`). |
| `RELEASE_HEALTH_REPORT_URL` | An http(s) endpoint that receives, as JSON observations, what this process learned about a Usenet release: release keys (`wd1`/`nh1`) and one provider hostname only, never a title, URL or NZB. Every NZB the built-in Usenet service resolves with a search-time key, and every NZB handed to a StremThru store with one, is sent as a pairing of the search key and the post's content key, once per key set and endpoint. An encrypted archive with no password supplied is sent as a `defect` (`encrypted`). A release the built-in Usenet engine cannot play because articles are gone is sent as `missing`, naming one host, and only while the engine is configured with exactly one provider whose host is listed in `RETENTION_RELAY_HOSTS`: with any other set of providers no `missing` is sent. Only damage found now counts: by an import the engine ran for that request (the first time it has described the release, not one it kept or already held), or since the engine last described the release (a check of its articles that ended, or more missing articles than before). A release read back from disk with damage found earlier, the first thing a restarted engine says, and anything known before the providers changed, send nothing. `missing` is not sent when articles were also lost another way during playback (unless a check failed the release as missing), or while a rebuild is running (what was found is kept and sent if the rebuild ends without making the release playable), or once the release plays again, or for a post that has an undated `<file>` or whose newest `<file>` is under two days old (then only the keys are paired). Every report is sent only after the post's message-ids are checked and found canonical; where they cannot be checked, or the post's content hash differs from the one the engine gave it, nothing is sent. NZBs are read for this in a worker thread, once each: a pairing already sent, or an NZB already read, is not read again. See `patches/57-release-health-reports.patch`. |
| `RELEASE_HEALTH_LOOKUP_URL` | An http(s) endpoint asked, as search results are filtered, which Usenet releases are known bad on every provider they would be fetched from (`POST {keys, hosts}`, answered with `{complete, results: {key: {status, at}}}`). It receives one-way release keys and provider hostnames only, never a title, URL or indexer name: the search-time key (`wd1`) and, for results of the built-in Newznab and Prowlarr addons that give an exact post time, a key of the release name and post day (`nd1`). A result whose age is only known roughly gets no name key. The hosts are those the user's gateway account reports, or this instance's own providers for its own Usenet service. Each service is judged by its own hosts alone, and services with the same hosts share one lookup. Results of a service are never judged when none of its hosts are known, when it has more than 32, or when any enabled provider cannot be read or is not a plain dotted hostname (an IPv6 address, a single-label name). Only results this instance's built-in addons found are judged: those of a wrapped AIOStreams addon name a service and a release key too, but the other instance fetches them, from providers not known here. `dead` (not under `RELEASE_BLOCKLIST_BACKBONE_GROUPING=domain`, as such a verdict covers whole backbones) and `unplayable` releases are removed and counted as blocklisted. `ok` for either key wins, otherwise the newest counts. The days either side of the post are not asked about, as a good repost often follows a bad post by a day. An override on the Blocklists page allows a release here too, `RELEASE_BLOCKLIST_ENABLED=false` turns this off, and when every result is flagged all are shown. That is decided for each group of addons fetched together, so a flagged release can still show when nothing else in its group is left. Nothing is removed on any error or an answer later than 1.5 seconds (for all lookups of one filter pass together; addon groups fetched one after another each have a pass); after a failure it is not asked for a minute. When it cannot place one of the hosts (`complete: false`), nothing is removed for that set of hosts, by earlier answers either, and it is not asked about that set for five minutes. Answers are kept in memory for five minutes, per set of hosts. See `patches/63-release-health-lookup.patch`. |
| `BUILTIN_NAB_UNCACHED_HOSTS` | Newznab/Torznab hosts whose search results are never kept, separated by commas, semicolons or spaces (`host`, `.domain`, `*.domain`). For indexers that run beside this instance and answer from their own collection: asking them again is free, and results kept for `BUILTIN_NAB_SEARCH_CACHE_TTL` (seven days) hide what was added or removed there since. Without Redis, identical searches within two seconds still share one answer. All other hosts are cached as before. Also a setting in the dashboard. See `patches/64-newznab-uncached-hosts.patch`. |
| `RETENTION_RELAY_URL` | Base URL of a retention relay (`/check`, then `/signal` for keys it wants). When the built-in Usenet engine, configured with exactly one provider whose host is listed in `RETENTION_RELAY_HOSTS`, finds articles of a post gone (found as for `missing` above, whether or not the release still plays), the post's message-ids are offered for that host with `repair`, for a post whose `<file>` elements are all dated and at least two days old. A request the relay did not answer with a 2xx is made again on the next such finding; once answered, it is not repeated for that post and host for an hour. No keep signal is sent. Works without `RELEASE_HEALTH_REPORT_URL`. |
| `RETENTION_RELAY_HOSTS` | Comma-separated provider hostnames that `missing` observations and retention relay requests may be about. Either is sent only while one of these is the only Usenet provider configured. Empty sends neither. |
| `CHANGELOG_URL` | Where the configuration page and the dashboard load the changelog from (a JSON list of entries, newest first). Defaults to the project's own. Empty shows no changelog. Also a setting in the dashboard. See `patches/61-release-notes-url.patch`. |
| `RELEASES_URL` | The GitHub releases feed the configuration page and the dashboard read to list releases and tell when a newer one is out. Defaults to the project's own. Empty lists none and skips the check. Also a setting in the dashboard. |
| `COMMUNITY_SUBMIT_URL` | Where shared items are submitted, for instances whose community site (`COMMUNITY_URL`) is a mirror: the share button opens `/submit` on this site and hands the item to it alone, and the "share yours" links go there. Empty (the default) uses the community site itself. Browsing, update checks and synced lists keep using `COMMUNITY_URL`. Also a setting in the dashboard. See `patches/62-community-submit-url.patch`. |

`SECRET_KEY` in the Dockerfile is a placeholder to let the smoke test start the
app. **It is not a usable key.** Any deployment must supply its own — it encrypts
stored configuration and the tokens embedded in install URLs.
