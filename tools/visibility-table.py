"""Render THREAT-MODEL §1 from visibility.json so the two never drift.

Usage:
  python tools/visibility-table.py                      # print the table
  python tools/visibility-table.py --embed THREAT-MODEL.md
Cell values: "yes" (visible), "if granted" (granted_to), "no".
A fact visible to "public" is visible to every actor.
"""
import json
import sys

START, END = "<!-- visibility-table:start -->", "<!-- visibility-table:end -->"


def render(json_path: str = "visibility.json") -> str:
    data = json.load(open(json_path, encoding="utf-8"))
    actors = data["actors"]
    lines = ["| Fact | " + " | ".join(actors) + " | How |", "|---" * (len(actors) + 2) + "|"]
    for f in data["facts"]:
        vis, granted = set(f["visible_to"]), set(f.get("granted_to", []))
        cells = []
        for a in actors:
            if "public" in vis or a in vis:
                cells.append("yes")
            elif a in granted:
                cells.append("if granted")
            else:
                cells.append("no")
        lines.append(f"| {f['fact']} | " + " | ".join(cells) + f" | {f['how']} |")
    return "\n".join(lines) + "\n"


def embed(md_path: str, json_path: str = "visibility.json") -> None:
    text = open(md_path, encoding="utf-8").read()
    head, rest = text.split(START, 1)
    _, tail = rest.split(END, 1)
    open(md_path, "w", encoding="utf-8", newline="\n").write(head + START + "\n" + render(json_path) + END + tail)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--embed":
        embed(sys.argv[2])
    else:
        sys.stdout.write(render())
