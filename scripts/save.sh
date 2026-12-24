#!/usr/bin/env bash
# Write ./upstream back out: files under a mods/ directory to mods/, and every
# commit after the hooks (tag `hooked`) as a patch, one file per commit. Then
# regenerate the README's lists. Hooks are edited in hooks/*.toml themselves.
#
#   scripts/save.sh
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=$(cat "$root/UPSTREAM")
dir=$root/upstream

if [ -d "$dir/.git/rebase-apply" ] || [ -d "$dir/.git/sequencer" ] || [ -f "$dir/.git/CHERRY_PICK_HEAD" ]; then
	echo "upstream has patches still to apply: finish with \`git -C upstream cherry-pick --continue\` first" >&2
	exit 1
fi
if ! git -C "$dir" rev-parse --quiet --verify hooked >/dev/null 2>&1; then
	echo "upstream holds no applied series: run scripts/apply.sh first" >&2
	exit 1
fi
if [ "$(git -C "$dir" rev-parse --quiet --verify "v$version^{commit}")" != "$(git -C "$dir" rev-parse hooked~1)" ]; then
	echo "upstream is not on omp $version: set UPSTREAM to the version you applied" >&2
	exit 1
fi
if ! git -C "$dir" merge-base --is-ancestor hooked HEAD; then
	echo "upstream's \"mods and hooks\" commit was changed: edit hooks/*.toml, or make it a commit of its own" >&2
	exit 1
fi
if [ -n "$(git -C "$dir" status --porcelain -- packages)" ]; then
	echo "upstream has uncommitted changes: commit them first" >&2
	exit 1
fi

mapfile -t mods < <(git -C "$dir" ls-tree -r --name-only HEAD -- packages | grep -E '^packages/[^/]+/(src|test)/mods/')
if [ ${#mods[@]} -eq 0 ]; then
	echo "upstream has none of our mods: run scripts/apply.sh first" >&2
	exit 1
fi
rm -rf "$root/mods/packages"
for file in "${mods[@]}"; do
	mkdir -p "$(dirname "$root/mods/$file")"
	git -C "$dir" show "HEAD:$file" >"$root/mods/$file"
done

patches=$(mktemp -d)
# Unnumbered subjects and a zero From line, so a patch file only changes when
# its own change does; full hashes, since short ones grow with the clone.
git -C "$dir" format-patch --quiet --full-index --no-numbered --zero-commit --no-signature \
	--base="v$version" --output-directory "$patches" hooked..HEAD \
	-- . ':(exclude)packages/*/src/mods/**' ':(exclude)packages/*/test/mods/**'
# git's note of the commits below the series, which changes with every mod and hook.
find "$patches" -name '*.patch' -exec sed -i '/^prerequisite-patch-id: /d' {} +
mkdir -p "$root/patches"
rm -f "$root"/patches/*.patch
find "$patches" -name '*.patch' -exec mv -t "$root/patches" {} +
python3 "$root/scripts/readme.py"
echo "saved ${#mods[@]} mod files and $(find "$root/patches" -name "*.patch" | wc -l) patches against omp $version"
