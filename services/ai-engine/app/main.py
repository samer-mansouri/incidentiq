"""WSGI entrypoint for the IncidentIQ AI Engine."""

from __future__ import annotations

from app import create_app

app = create_app()

if __name__ == "__main__":
    settings = app.config["SETTINGS"]
    app.run(host="0.0.0.0", port=settings.port)
