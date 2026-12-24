#!/usr/bin/env python3
"""The mod and patch lists in README.md and docs/series.svg, written from the files' own headers.

    scripts/readme.py           rewrite both
    scripts/readme.py --check   fail when either is out of date or a header is incomplete
    scripts/readme.py --notes   print the list as release notes
"""

import email
import email.policy
import pathlib
import re
import sys

from diagram import render

ROOT = pathlib.Path(__file__).resolve().parent.parent
README = ROOT / "README.md"
DIAGRAM = ROOT / "docs" / "series.svg"
START, END = "<!-- patches:start -->", "<!-- patches:end -->"
MODS_START, MODS_END = "<!-- mods:start -->", "<!-- mods:end -->"
STATUS = re.compile(r"^(Pending|(Submitted|Backport|Inappropriate|Denied) \[.+\])$")
TRAILER = re.compile(r"^[A-Za-z][A-Za-z-]*: ")


def read(path: pathlib.Path) -> dict:
    message = email.message_from_bytes(path.read_bytes(), policy=email.policy.default)
    subject = re.sub(r"^\[PATCH[^\]]*\]\s*", "", " ".join(str(message["Subject"]).split()))
    text = str(message.get_content()) if not message.is_multipart() else ""
    body = text.split("\n---\n", 1)[0].strip().splitlines()
    trailers = []
    while body and TRAILER.match(body[-1]):
        trailers.insert(0, body.pop())
    status = next((t.split(": ", 1)[1].strip() for t in trailers if t.startswith("Upstream-Status: ")), None)
    if status is None or not STATUS.match(status):
        sys.exit(f"{path.name}: needs an `Upstream-Status:` trailer (Pending, Submitted [where], "
                 f"Backport [version], Inappropriate [why] or Denied [why]), not {status!r}")
    description = "\n".join(body).strip()
    if not description:
        sys.exit(f"{path.name}: needs a description of what the patch does and why")
    match = re.match(r"^\w+\(([^)]+)\): (.+)$", subject)
    package, change = match.groups() if match else ("", subject)
    return {"file": path.name, "number": path.name[:4], "subject": subject, "package": package,
            "change": change, "status": status, "description": description}


def patches() -> list:
    return [read(path) for path in sorted((ROOT / "patches").glob("*.patch"))]


def mods() -> list:
    """Each mod with the first sentence of its header."""
    items = []
    for path in sorted((ROOT / "mods/packages").glob("*/src/mods/*.ts")):
        if path.name == "index.ts":
            continue
        header = re.match(r"/\*\*(.*?)\*/", path.read_text(), re.S)
        text = " ".join(re.sub(r"^\s*\*", "", header[1], flags=re.M).split()) if header else ""
        if not text:
            sys.exit(f"{path.relative_to(ROOT)}: needs a header that says what it does")
        items.append({"path": str(path.relative_to(ROOT)), "name": path.stem, "package": path.parts[-4],
                      "summary": re.split(r"(?<=\.)\s|:\s", text)[0].rstrip(".")})
    return items


def mod_section(items: list) -> str:
    lines = [MODS_START, "", "| Mod | Package | What it does |", "|---|---|---|"]
    lines += [f"| [{m['name']}]({m['path']}) | {m['package']} | {m['summary']} |" for m in items]
    return "\n".join([*lines, "", MODS_END])


def fill(text: str, start: str, end: str, new: str) -> str:
    if start not in text or end not in text:
        sys.exit(f"README.md needs the {start} and {end} markers")
    head, rest = text.split(start, 1)
    return head + new + rest.split(end, 1)[1]


def section(items: list) -> str:
    lines = [START, "", "| # | Package | Change | Upstream |", "|---|---|---|---|"]
    for p in items:
        lines.append(f"| {p['number']} | {p['package']} | [{p['change']}](patches/{p['file']}) | {p['status']} |")
    lines += ["", END]
    return "\n".join(lines)


def main() -> None:
    items, ours = patches(), mods()
    if "--notes" in sys.argv:
        print("\n".join([f"- {m['summary']}" for m in ours] + [f"- {p['subject']}" for p in items]))
        return
    text = README.read_text()
    updated = fill(fill(text, MODS_START, MODS_END, mod_section(ours)), START, END, section(items))
    diagram = render([{"number": "mods + hooks", "package": "ai"}, *items])
    if "--check" in sys.argv:
        if updated != text or not DIAGRAM.exists() or DIAGRAM.read_text() != diagram:
            sys.exit("README.md or docs/series.svg is out of date: run scripts/readme.py")
        return
    README.write_text(updated)
    DIAGRAM.parent.mkdir(exist_ok=True)
    DIAGRAM.write_text(diagram)


if __name__ == "__main__":
    main()
