"""Module entry point for `python -m evaluations.matched`."""

from __future__ import annotations

import sys

from evaluations.matched.cli import main

if __name__ == "__main__":
    sys.exit(main())
