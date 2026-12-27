#!/usr/bin/env bash
set -euo pipefail

# Runs an Argo CD lab experiment against an in-cluster git:// repository in namespace lab-argocd:
#   1. Starts an in-cluster git daemon serving /srv/git/lab-repo.git
#   2. Creates the Application and triggers a healthy sync
#   3. Applies live drift (ConfigMap edit) and observes OutOfSync
#   4. Commits an invalid manifest (triggers failed sync) and reverts (recovery)
#   5. Posts Application JSON to ${COLLECTOR_URL}/v1/argocd if COLLECTOR_INBOUND_TOKEN is set

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LAB_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
KUBECONFIG_PATH="${LAB_KUBECONFIG:-${LAB_DIR}/state/kubeconfig}"
COLLECTOR_URL="${COLLECTOR_URL:-http://127.0.0.1:4330}"

if [ ! -f "$KUBECONFIG_PATH" ]; then
  echo "ERROR: lab kubeconfig not found at ${KUBECONFIG_PATH}" >&2
  exit 1
fi

K=(kubectl --kubeconfig "$KUBECONFIG_PATH")

post_app_status() {
  if [ -n "${COLLECTOR_INBOUND_TOKEN:-}" ]; then
    "${K[@]}" -n argocd get application reference-app-argocd -o json \
      | curl -fsS -X POST "${COLLECTOR_URL%/}/v1/argocd" \
        -H "Authorization: Bearer ${COLLECTOR_INBOUND_TOKEN}" \
        -H "Content-Type: application/json" \
        --data-binary @- >/dev/null
    echo "OK: Posted Argo CD Application status to ${COLLECTOR_URL%/}/v1/argocd"
  fi
}

echo "1/5 Deploying in-cluster git daemon in namespace lab-argocd..."
"${K[@]}" -n lab-argocd apply -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: lab-git
  namespace: lab-argocd
  labels:
    incidentiq.lab: "true"
    app.kubernetes.io/name: lab-git
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: lab-git
  template:
    metadata:
      labels:
        incidentiq.lab: "true"
        app.kubernetes.io/name: lab-git
    spec:
      automountServiceAccountToken: false
      containers:
        - name: git-daemon
          # This image has a complete git. alpine/git comes without `git daemon`.
          image: quay.io/argoproj/argocd:v2.13.3
          command:
            - sh
            - -ec
            - |
              export HOME=/srv/git
              mkdir -p /srv/git/work/app
              cat > /srv/git/work/app/configmap.yaml <<'YAML'
              apiVersion: v1
              kind: ConfigMap
              metadata:
                name: lab-argocd-sample
                namespace: lab-argocd
                labels:
                  incidentiq.lab: "true"
              data:
                mode: healthy
              YAML
              cd /srv/git/work
              git config --global user.name "lab"
              git config --global user.email "lab@incidentiq.local"
              git init -b main
              git add .
              git commit -m "initial healthy manifest"
              git clone --bare /srv/git/work /srv/git/lab-repo.git
              touch /srv/git/lab-repo.git/git-daemon-export-ok
              exec git daemon --reuseaddr --export-all --base-path=/srv/git --listen=0.0.0.0 --port=9418 /srv/git
          ports:
            - name: git
              containerPort: 9418
          volumeMounts:
            - name: repositories
              mountPath: /srv/git
          resources:
            requests:
              cpu: 25m
              memory: 32Mi
            limits:
              cpu: 100m
              memory: 64Mi
          securityContext:
            allowPrivilegeEscalation: false
      volumes:
        - name: repositories
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: lab-git
  namespace: lab-argocd
  labels:
    incidentiq.lab: "true"
spec:
  selector:
    app.kubernetes.io/name: lab-git
  ports:
    - name: git
      port: 9418
      targetPort: git
EOF

"${K[@]}" -n lab-argocd rollout status deployment/lab-git --timeout=90s

echo "2/5 Applying AppProject and Application..."
"${K[@]}" apply -f "${SCRIPT_DIR}/appproject.yaml"
"${K[@]}" apply -f "${SCRIPT_DIR}/application.yaml"

# Trigger initial sync via Operation patch (no argocd-server required in core mode).
"${K[@]}" -n argocd patch application reference-app-argocd --type=merge -p '{"operation":{"sync":{"revision":"main"}}}'
sleep 10
post_app_status

echo "3/5 Introducing live drift on ConfigMap lab-argocd-sample..."
"${K[@]}" -n lab-argocd patch configmap lab-argocd-sample --type=merge -p '{"data":{"mode":"drifted"}}' || true
sleep 10
post_app_status

echo "4/5 Pushing invalid manifest commit into lab-repo.git to induce failed sync..."
"${K[@]}" -n lab-argocd exec deploy/lab-git -- sh -ec '
  export HOME=/srv/git
  cd /srv/git/work
  cat > app/configmap.yaml <<YAML
apiVersion: v1
kind: ConfigMap
metadata:
  name: lab-argocd-sample
  namespace: lab-argocd
  labels:
    incidentiq.lab: "true"
data:
  invalid: [unclosed
YAML
  git add app/configmap.yaml
  git commit -m "introduce invalid yaml"
  git clone --bare /srv/git/work /srv/git/lab-repo-bad.git
  rm -rf /srv/git/lab-repo.git
  mv /srv/git/lab-repo-bad.git /srv/git/lab-repo.git
  touch /srv/git/lab-repo.git/git-daemon-export-ok
'
"${K[@]}" -n argocd patch application reference-app-argocd --type=merge -p '{"operation":{"sync":{"revision":"main"}}}'
sleep 10
post_app_status

echo "5/5 Reverting invalid commit and recovering..."
"${K[@]}" -n lab-argocd exec deploy/lab-git -- sh -ec '
  export HOME=/srv/git
  cd /srv/git/work
  git revert --no-edit HEAD
  git clone --bare /srv/git/work /srv/git/lab-repo-ok.git
  rm -rf /srv/git/lab-repo.git
  mv /srv/git/lab-repo-ok.git /srv/git/lab-repo.git
  touch /srv/git/lab-repo.git/git-daemon-export-ok
'
"${K[@]}" -n argocd patch application reference-app-argocd --type=merge -p '{"operation":{"sync":{"revision":"main"}}}'
sleep 10
post_app_status

echo "OK: Argo CD drift, failed sync, and recovery experiment completed."
