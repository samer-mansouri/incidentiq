FROM grafana/k6:0.55.0

WORKDIR /scripts
COPY --chown=k6:k6 simulation/fixtures/db/fixtures.json /scripts/fixtures/db/fixtures.json
COPY --chown=k6:k6 simulation/traffic/lib.js /scripts/traffic/lib.js
COPY --chown=k6:k6 simulation/traffic/load.js /scripts/traffic/load.js

ENV SIM_GATEWAY_URL=http://sim-gateway:4100
ENV SEED=42
ENV TARGET_RPS=10
ENV DURATION_SECONDS=60
ENV WARMUP_SECONDS=5
ENV SUMMARY_PATH=/tmp/k6-summary.json

ENTRYPOINT ["k6", "run", "/scripts/traffic/load.js"]
