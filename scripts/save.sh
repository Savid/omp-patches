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
if ! git -C "$dir" merge-base --is-ancestor hooked HEAD; then
	echo "upstream's \"mods and hooks\" commit was changed: edit hooks/*.toml, or make it a commit of its own" >&2
	exit 1
fi
if [ -n "$(git -C "$dir" status --porcelain -- packages)" ]; then
	echo "upstream has uncommitted changes: commit them first" >&2
	exit 1
fi

rm -rf "$root/mods/packages"
mapfile -t mods < <(git -C "$dir" ls-tree -r --name-only HEAD -- packages | grep -E '^packages/[^/]+/(src|test)/mods/')
for file in "${mods[@]}"; do
	mkdir -p "$(dirname "$root/mods/$file")"
	git -C "$dir" show "HEAD:$file" >"$root/mods/$file"
done

rm -f "$root"/patches/*.patch
# Unnumbered subjects and a zero From line, so a patch file only changes when
# its own change does; full hashes, since short ones grow with the clone.
git -C "$dir" format-patch --quiet --full-index --no-numbered --zero-commit --no-signature \
	--base="v$version" --output-directory "$root/patches" hooked..HEAD \
	-- . ':(exclude)packages/*/src/mods/**' ':(exclude)packages/*/test/mods/**'
python3 "$root/scripts/readme.py"
echo "saved ${#mods[@]} mod files and $(find "$root/patches" -name "*.patch" | wc -l) patches against omp $version"
