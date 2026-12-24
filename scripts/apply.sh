#!/usr/bin/env bash
# Check out omp at a release tag in ./upstream, add our mods and the hooks that
# call them, and apply the patch series on top.
#
#   scripts/apply.sh [version]    # default: the version in UPSTREAM
#
# A hook whose line omp no longer has is listed: point it at the new code in
# hooks/*.toml. When a patch conflicts, resolve it in ./upstream and
# `git -C upstream cherry-pick --continue`. Then scripts/save.sh.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
version=${1:-$(cat "$root/UPSTREAM")}
repo=${OMP_UPSTREAM_REPO:-https://github.com/can1357/oh-my-pi.git}
dir=$root/upstream

omp() {
	git -C "$dir" -c user.name="omp-patches" -c user.email="omp-patches@users.noreply.github.com" "$@"
}

if [ -d "$dir/.git" ]; then
	git -C "$dir" am --abort >/dev/null 2>&1 || true
	git -C "$dir" cherry-pick --abort >/dev/null 2>&1 || true
else
	git init --quiet "$dir"
fi

shopt -s nullglob
patches=("$root"/patches/*.patch)

# Our mods go in as new files, so a stray one would become part of them unseen.
stray=$(git -C "$dir" ls-files --others --exclude-standard -- packages)
if [ -n "$stray" ]; then
	printf 'upstream has files that no commit holds; commit or remove them first:\n%s\n' "$stray" >&2
	exit 1
fi

# Branch $1 at release commit $2, with the mods and hooks of $3 as its first commit.
start() {
	git -C "$dir" checkout --quiet --force -B "$1" "$2"
	cp -r "$3/mods/packages" "$dir/"
	if ! python3 "$3/scripts/hooks.py" "$dir"; then
		echo "while adding the hooks to omp at $2" >&2
		git -C "$dir" add packages && git -C "$dir" reset --quiet --hard
		exit 1
	fi
	git -C "$dir" add packages
	omp commit --quiet --no-verify -m "mods and hooks"
}

git -C "$dir" fetch --quiet --depth 1 "$repo" "refs/tags/v$version:refs/tags/v$version"
target=$(git -C "$dir" rev-parse "v$version^{commit}")
base=$(grep -h '^base-commit: ' "${patches[@]}" /dev/null | head -1 | cut -d' ' -f2 || true)

if [ -z "$base" ] || [ "$base" = "$target" ]; then
	start patched "$target" "$root"
	git -C "$dir" tag --force hooked >/dev/null
	[ ${#patches[@]} -eq 0 ] || omp am --quiet --3way --keep-cr "${patches[@]}"
else
	# The series was saved against another release. Rebuild it there first, then
	# carry it over commit by commit: a patch's own context is not enough to
	# merge from, since a later patch builds on files earlier ones changed.
	git -C "$dir" cat-file -e "$base^{commit}" 2>/dev/null || git -C "$dir" fetch --quiet --depth 1 "$repo" "$base"
	# With the mods and hooks it was saved with: those here may be fixed for the new omp.
	was=$root
	if git -C "$root" diff --quiet HEAD -- patches; then
		was=$(mktemp -d)
		git -C "$root" archive "$(git -C "$root" log -1 --format=%H -- patches)" mods hooks scripts | tar -x -C "$was"
	fi
	start series "$base" "$was"
	from=$(git -C "$dir" rev-parse HEAD)
	omp am --quiet --3way --keep-cr "${patches[@]}"
	# Mergiraf, when installed, merges by syntax: two lines added in one place do not conflict.
	if command -v mergiraf >/dev/null; then
		printf '*.ts merge=mergiraf\n*.tsx merge=mergiraf\n' >"$dir/.git/info/attributes"
		git -C "$dir" config merge.mergiraf.driver 'mergiraf merge --git %O %A %B -s %S -x %X -y %Y -p %P -l %L'
	fi
	start patched "$target" "$root"
	git -C "$dir" tag --force hooked >/dev/null
	omp cherry-pick "$from..series" >/dev/null
fi
echo "applied the mods and ${#patches[@]} patches to omp $version"
