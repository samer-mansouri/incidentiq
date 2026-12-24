FROM python:3.11.9-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    AI_ENGINE_PORT=5000 \
    AI_ENGINE_SCHEMAS_DIR=/app/contracts/schemas

WORKDIR /app

RUN groupadd --system appgroup && useradd --system --gid appgroup --home /app appuser

COPY services/ai-engine/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY services/ai-engine/app /app/app
COPY packages/contracts/schemas /app/contracts/schemas

RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 5000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/health', timeout=2)" || exit 1

CMD ["gunicorn", "--bind", "0.0.0.0:5000", "--workers", "2", "--threads", "4", "--timeout", "90", "app.main:app"]
