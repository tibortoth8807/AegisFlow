# Kubernetes

`base/` holds the Aegis Flow workloads – API (2 replicas, probes, PDB), workers (headless service so Prometheus scrapes
each replica, HPA 2–6, PDB) and PostgreSQL – and `overlays/local/` adapts them to a local cluster.
Camunda itself comes from the official Helm chart (`camunda/values.yaml`).

```bash
kind create cluster --name aegis-flow
helm install camunda camunda/camunda-platform -n aegis-flow --create-namespace -f k8s/camunda/values.yaml
docker build -f src/AegisFlow.Api/Dockerfile -t aegisflow-api:dev .
docker build -f src/AegisFlow.Workers/Dockerfile -t aegisflow-workers:dev .
kind load docker-image aegisflow-api:dev aegisflow-workers:dev --name aegis-flow
kubectl apply -k k8s/overlays/local
kubectl -n aegis-flow port-forward svc/api 5090:80
```

Things worth noticing (they are the CKAD topics): probes split into startup / readiness / liveness, resource requests and
limits, `securityContext` (non-root, read-only root filesystem, no capabilities), config in a ConfigMap and secrets in a
Secret consumed with `envFrom`, a headless Service, an HPA, PodDisruptionBudgets, a StatefulSet with a volume claim
template, the downward API (`Workers__Name` = pod name, shown in Operate as the job's worker), kustomize overlays.

The CI validates the rendered manifests with kubeconform.
