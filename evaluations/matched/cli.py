"""CLI for the matched-comparison evaluation harness."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Sequence

from evaluations.matched import DEFAULT_MAX_COST_PER_RUN_USD, STRATEGIES
from evaluations.matched.freeze import (
    DEFAULT_INDEPENDENT_DATASET,
    DEFAULT_MANIFEST_PATH,
    write_manifest,
)
from evaluations.matched.runner import RunnerConfig, load_existing_results, run_matched_eval
from evaluations.matched.schema import load_matched_dataset
from evaluations.matched.score import score_results, write_score_outputs
from evaluations.matched.store import PsycopgSqlExecutor


def _parse_csv(raw: str | None) -> list[str] | None:
    if not raw:
        return None
    items = [item.strip() for item in raw.split(",") if item.strip()]
    return items or None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m evaluations.matched",
        description="Matched-comparison evaluation harness for IncidentIQ.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List cases in a matched dataset split.")
    p_list.add_argument("--split", default="dev", help="Dataset split or path (dev, validation, independent).")

    p_freeze = sub.add_parser("freeze", help="Write a SHA-256 freeze manifest for the independent set.")
    p_freeze.add_argument("--dataset", default=str(DEFAULT_INDEPENDENT_DATASET))
    p_freeze.add_argument("--out", default=str(DEFAULT_MANIFEST_PATH))
    p_freeze.add_argument("--extra", nargs="*", default=[])

    p_score = sub.add_parser("score", help="Score a JSONL results file and write summary JSON + Markdown.")
    p_score.add_argument("--results", required=True, help="JSONL results file path.")
    p_score.add_argument("--dataset", required=True, help="Dataset split or JSON path.")
    p_score.add_argument("--out", required=True, help="Output summary JSON path.")
    p_score.add_argument("--md", default=None, help="Output Markdown report path.")
    p_score.add_argument("--name", default=None, help="Summary report name.")
    p_score.add_argument("--notes", default="", help="Optional run notes.")

    p_run = sub.add_parser("run", help="Run matched-comparison evaluation against a live stack.")
    p_run.add_argument("--split", required=True, help="Dataset split or JSON path.")
    p_run.add_argument("--provider", choices=["fixture", "openai"], default="fixture")
    p_run.add_argument("--strategies", default=",".join(STRATEGIES))
    p_run.add_argument("--cases", default=None, help="Comma-separated case IDs to execute.")
    p_run.add_argument("--out", required=True, help="Output JSONL results file path.")
    p_run.add_argument("--overlap", action="store_true", help="Overlap engine calls with next case traffic (max 2).")
    p_run.add_argument("--resume", action="store_true", help="Resume an interrupted results file.")
    p_run.add_argument("--max-usd", type=float, default=None, help="Hard spend cap (required for openai).")
    p_run.add_argument("--max-cost-per-run", type=float, default=DEFAULT_MAX_COST_PER_RUN_USD)
    p_run.add_argument("--model-id", default=None)
    p_run.add_argument("--manifest", default=str(DEFAULT_MANIFEST_PATH))
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "list":
        ds = load_matched_dataset(args.split)
        for c in ds.cases:
            cats = ",".join(cause.category for cause in c.expected.causes) or "none"
            print(f"{c.case_id}\tseed={c.seed}\tdifficulty={c.difficulty}\tincident={c.expected.incident}\tcauses={cats}")
        return 0

    if args.command == "freeze":
        manifest = write_manifest(
            Path(args.out),
            dataset_path=Path(args.dataset),
            extra_files=[Path(p) for p in args.extra],
        )
        print(json.dumps({"out": args.out, "manifest_hash": manifest["manifest_hash"], "files": len(manifest["files"])}))
        return 0

    if args.command == "score":
        ds = load_matched_dataset(args.dataset)
        records = load_existing_results(Path(args.results))
        summary = score_results(ds, records, name=args.name, notes=args.notes)
        md_path = Path(args.md) if args.md else Path(args.out).with_suffix(".md")
        write_score_outputs(summary, Path(args.out), md_path)
        print(json.dumps({"out": args.out, "md": str(md_path), "case_count": summary["case_count"]}))
        return 0

    if args.command == "run":
        if args.provider == "openai" and (args.max_usd is None or args.max_usd <= 0):
            parser.error("--max-usd (> 0) is required when --provider openai")
        ds = load_matched_dataset(args.split)
        strategies = tuple(_parse_csv(args.strategies) or STRATEGIES)
        case_filter = set(_parse_csv(args.cases)) if args.cases else None
        dsn = os.environ.get("DATABASE_URL_PLATFORM", "")
        if not dsn:
            parser.error("DATABASE_URL_PLATFORM environment variable is required")
        db = PsycopgSqlExecutor(dsn)
        cfg = RunnerConfig.from_env(
            provider=args.provider,
            strategies=strategies,
            max_usd=args.max_usd,
            max_cost_per_run_usd=args.max_cost_per_run,
            model_id=args.model_id,
            overlap=bool(args.overlap),
            resume=bool(args.resume),
            manifest_path=Path(args.manifest),
        )
        if not cfg.sim_dsn:
            parser.error("DATABASE_URL_SIMULATION environment variable is required to restock the shop before each case")
        summary = run_matched_eval(
            ds, cfg=cfg, db=db, out_path=Path(args.out), shop_db=PsycopgSqlExecutor(cfg.sim_dsn), case_filter=case_filter
        )
        print(json.dumps(summary, indent=2))
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main())
