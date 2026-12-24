#!/usr/bin/env python3
"""Put the calls into our mods in omp's source, as hooks/*.toml lists them.

    scripts/hooks.py <omp checkout>

A hook names one line of omp's code by the text it starts with, after its
indentation (`replace` names all of the line), and what to add around it. `in`
names the function, `case` or type that line must be in. Code next to the line
can change freely; when the line itself is gone, or is there more than once,
every hook that fails is listed and nothing is written.
"""

import pathlib
import re
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
IMPORT = 'import * as mods from "{}mods";\n'


def load() -> list:
    return [h for f in sorted((ROOT / "hooks").glob("*.toml")) for h in tomllib.loads(f.read_text())["hook"]]


def block(text: str, scope: str) -> tuple[int, int]:
    """Where the code that `scope` opens starts and ends, told by indentation."""
    if text.count(scope) != 1:
        raise LookupError(f"`{scope}` is there {text.count(scope)} times")
    at = text.index(scope)
    line = text[text.rfind("\n", 0, at) + 1 : at]
    depth = len(line) - len(line.lstrip("\t"))
    # Its first line back at the same depth ends it, but for the end of its own parameters.
    end = re.compile(rf"^\t{{0,{depth}}}[^\t\n)\]>]", re.M).search(text, text.index("\n", at) + 1)
    return at + len(scope), end.start() if end else len(text)


def place(text: str, hook: dict) -> str:
    """`text` with one hook in it; raises LookupError when its line cannot be told."""
    scope = hook.get("in")
    start, stop = block(text, scope) if scope else (0, len(text))
    how = next(k for k in ("after", "before", "replace") if k in hook)
    anchor, times = hook[how], hook.get("times", 1)
    # A replaced line may start with an assignment the hook leaves alone.
    lead = r"[^\n]*? ?" if anchor.startswith("=") else ""
    rest = "" if how == "replace" else r"[^\n]*"
    found = list(re.finditer(rf"^(\t*)({lead}){re.escape(anchor)}{rest}\n", text[start:stop], re.M))
    if len(found) != times:
        raise LookupError(f"`{anchor}` is there {len(found)} times" + (f" in `{scope}`" if scope else ""))
    for m in reversed(found):
        indent, head = m[1], m[2]
        lines = hook["add"].strip("\n").split("\n") if hook["add"] else []
        added = "".join(f"{indent}{head if n == 0 else ''}{line}\n" for n, line in enumerate(lines))
        at = start + (m.end() if how == "after" else m.start())
        text = text[:at] + added + text[start + m.end() if how == "replace" else at:]
    return text


def install(read, hooks: list) -> tuple[dict, list]:
    """The files the hooks change, and what is wrong with those that fit nowhere."""
    files, errors = {}, []
    for hook in hooks:
        name = hook["file"]
        try:
            files[name] = place(files.get(name) or read(name), hook)
        except (LookupError, OSError) as error:
            errors.append(f"{name}: {error}")
    for name, text in files.items():
        if "mods." in text:
            up = "../" * (len(pathlib.PurePath(name).parts) - 4)
            first = re.search(r"^import [^\n]*(?:from |\{$|\"|')", text, re.M)
            at = first.start() if first else 0
            files[name] = text[:at] + IMPORT.format(up) + text[at:]
    return files, errors


def main() -> None:
    omp = pathlib.Path(sys.argv[1])
    hooks = load()
    files, errors = install(lambda name: (omp / name).read_text(), hooks)
    if errors:
        sys.exit("These hooks do not fit this omp:\n  " + "\n  ".join(errors))
    for name, text in files.items():
        (omp / name).write_text(text)
    print(f"placed {len(hooks)} hooks in {len(files)} files")


if __name__ == "__main__":
    main()
