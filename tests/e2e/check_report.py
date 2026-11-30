"""Assert the stub's report for the OpenClaw target: every should_reply event got a
reply, every should-stay-silent event stayed silent, nothing unattributed / dropped.

usage: python check_report.py recordings/report.json [--target openclaw]
"""

from __future__ import annotations

import argparse
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("report")
    parser.add_argument("--target", default="openclaw")
    args = parser.parse_args()

    with open(args.report, encoding="utf-8") as fh:
        data = json.load(fh)
    targets = {t["target"]: t for t in data.get("targets", [])}
    if args.target not in targets:
        print(f"FAIL: target {args.target!r} missing from report ({sorted(targets)})")
        return 1
    t = targets[args.target]
    s = t["summary"]
    print(json.dumps(s, ensure_ascii=False, indent=2))

    checks = {
        "at least one should_reply event": s["should_reply"] > 0,
        "at least one should-stay-silent event": s["should_silent"] > 0,
        "no missed replies": s["missed"] == 0,
        "no false replies": s["false_reply"] == 0,
        "every should_reply event answered": s["hit"] == s["should_reply"],
        "every silent event stayed silent": s["silent_ok"] == s["should_silent"],
        "no dropped events (target was connected)": s["events_dropped"] == 0,
        "no unattributed sends": s["unattributed_sends"] == 0,
        "no ambiguous sends": s["ambiguous_sends"] == 0,
        "no auth failures": s["auth_failed"] == 0,
    }
    failed = [name for name, ok in checks.items() if not ok]
    for name, ok in checks.items():
        print(f"{'PASS' if ok else 'FAIL'}: {name}")
    if failed:
        print("\nper-event verdicts:")
        for ev in t.get("events", []):
            print(f"  {ev.get('id')}: {ev.get('verdict')} replies={ev.get('replies')}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
