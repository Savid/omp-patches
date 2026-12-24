# omp-patches

[omp](https://github.com/can1357/oh-my-pi)'s auth broker and gateway, with a few patches on top.

![A new omp release, with the patch series applied in order, checked and tested, becomes the ghcr.io/savid/omp image](docs/series.svg)

Every hour CI looks for a new omp release and applies the series to its tag. It checks every package the series touches,
runs the tests around what it changes, and starts the built image. Then it publishes
`ghcr.io/savid/omp:<omp version>-r<n>` (also `:<omp version>` and `:latest`) for linux/amd64 and linux/arm64. The image
is the release as published, with only the patched files swapped in.

Every image is signed keylessly with cosign by the release workflow. Verify before running one:

```sh
cosign verify ghcr.io/savid/omp:<tag> --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Savid/omp-patches/\.github/workflows/(release|sign)\.yml@refs/heads/master$'
```

## Mods

Our own code, in files omp does not have: `mods/packages/` mirrors omp's `packages/`. omp calls into it through the
hooks in `hooks/*.toml`, each one or a few lines placed next to a line of omp's code that it names. omp can change
anything around that line without a conflict; when the line itself goes, the build stops and names the hook.

<!-- mods:start -->

| Mod | Package | What it does |
|---|---|---|
| [anthropic-reasoning](mods/packages/ai/src/mods/anthropic-reasoning.ts) | ai | Signed Anthropic thinking over Chat Completions, which has no native slot for a thinking signature |
| [codex-reasoning](mods/packages/ai/src/mods/codex-reasoning.ts) | ai | Codex reasoning through the gateway |
| [left-out-thinking](mods/packages/ai/src/mods/left-out-thinking.ts) | ai | Prompt caching keeps working when a client leaves out older thinking |
| [usage](mods/packages/ai/src/mods/usage.ts) | ai | The gateway reports upstream usage and cost |
| [openai-models](mods/packages/coding-agent/src/mods/openai-models.ts) | coding-agent | `openai/<id>` always means the Codex subscription |

<!-- mods:end -->

## Patches

Changes that rework omp's own code, applied on top with git. Each patch's header says what it changes and why. Upstream status is `Pending` (not sent), `Submitted [where]`,
`Backport [version]`, `Inappropriate [why]` or `Denied [why]`.

<!-- patches:start -->

| # | Package | Change | Upstream |
|---|---|---|---|
| 0001 | ai | [keep message digests, not messages, in anthropic thread anchors](patches/0001-fix-ai-keep-message-digests-not-messages-in-anthropi.patch) | Pending |
| 0002 | ai | [drain accounts whose saved reset is about to lapse](patches/0002-feat-ai-drain-accounts-whose-saved-reset-is-about-to.patch) | Pending |
| 0003 | coding-agent | [auth gateway spends saved resets before they expire](patches/0003-feat-coding-agent-auth-gateway-spends-saved-resets-b.patch) | Pending |
| 0004 | ai | [auth gateway serves each chat request's usage by conversation](patches/0004-feat-ai-auth-gateway-serves-each-chat-request-s-usag.patch) | Pending |
| 0005 | ai | [poll account usage gently](patches/0005-fix-ai-poll-account-usage-gently.patch) | Pending |
| 0006 | ai | [auth gateway serves its account ranking and saved-reset plan](patches/0006-feat-ai-auth-gateway-serves-its-account-ranking-and-.patch) | Pending |
| 0007 | ai | [auth gateway finishes its answers before it stops](patches/0007-feat-ai-auth-gateway-finishes-its-answers-before-it-.patch) | Pending |

<!-- patches:end -->

## Run

```sh
docker run … ghcr.io/savid/omp:latest broker    # credential vault on :8765; needs OMP_AUTH_BROKER_TOKEN
docker run … ghcr.io/savid/omp:latest gateway   # auth gateway on :4000; needs OMP_AUTH_BROKER_URL, /state/broker-token
```

State lives in `/state`. The two saved-reset patches spend saved Claude and Codex resets before they expire, only with
consent in the gateway's `/state/.omp/agent/config.yml`:

```yaml
claudeResets: { autoRedeem5h: "yes", autoRedeemWeekly: "yes", autoRedeemFable: "yes" }
codexResets: { autoRedeem5h: "yes", autoRedeemWeekly: "yes" }
```

## Change something

```sh
scripts/apply.sh    # omp at UPSTREAM in ./upstream: mods and hooks, then one commit per patch
                    # edit and commit there: the commit message is the patch header
scripts/test.sh     # check and test what we change
scripts/save.sh     # write mods/, patches/, this README and the diagram back from the commits
```

Apply starts over from omp's release, so save first: commits in `upstream/` that are not saved are lost.

Prefer a mod with a hook over a patch. To add one: write `packages/<package>/src/mods/<name>.ts` in `upstream/`, with a
header comment whose first sentence says what it does, export it from `index.ts` beside it, commit and save. Then
call it as `mods.<function>(…)` from a hook in `hooks/*.toml` (`scripts/hooks.py` adds the import) and apply again.

When a new omp breaks something, `scripts/apply.sh <version>` says what: a hook to point at new code, or a patch to
resolve and `git -C upstream cherry-pick --continue`. Then set `UPSTREAM`, run
`(cd gateway && bun add --exact @oh-my-pi/pi-coding-agent@<version>)`, test and save. Have
[Mergiraf](https://mergiraf.org) on the `PATH`, as in CI: more patches merge by themselves.
