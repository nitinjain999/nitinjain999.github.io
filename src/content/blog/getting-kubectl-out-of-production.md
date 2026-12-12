---
title: "Getting kubectl out of production"
date: 2026-12-12
description: "How I set up Flux so Git is the only way changes reach a production cluster, and the RBAC, secrets and incident rules that make it stick."
tags: ["GitOps", "Flux CD", "Kubernetes", "RBAC", "Platform engineering"]
draft: false
image: "/assets/blog/getting-kubectl-out-of-production/gitops-flow.svg"
imageAlt: "Diagram: a developer's pull request goes through review and CI gates (lint, policy, security scan) and merges to a GitHub repository. Inside the production cluster, Flux runs in the flux-system namespace: source-controller pulls the repository every minute, and kustomize-controller fetches the artifact from source-controller, then applies, prunes and health-checks the workloads, re-applying every 10 minutes to correct drift. On-call engineers reach the cluster only through an amber, audited break-glass path with just-in-time access; a kubectl apply from a laptop is refused by RBAC because humans have the view role."
---

At ATG, between 2019 and 2021, teams were moving off legacy infrastructure onto OpenShift 3, and changes were applied to the clusters by hand. I set up Flux CD so that Git held the cluster state, with a CI/CD path from commit to cluster that ran quality and security gates on the way. Manual `kubectl apply` in production stopped. Over the same period the betting and racing workloads held 99.999% uptime.

Flux has changed a lot since then, so the config below is how I'd set it up today. The diagram above shows the shape of it.

## The setup I use today

Two objects do most of the work. A `GitRepository` tells source-controller where the config lives and how often to fetch it. A `Kustomization` tells kustomize-controller which path to apply, how often to reconcile, and what has to be healthy before a reconcile counts as done.

```yaml
apiVersion: source.toolkit.fluxcd.io/v1
kind: GitRepository
metadata:
  name: platform
  namespace: flux-system
spec:
  interval: 1m
  url: ssh://git@github.com/example-org/platform-config
  ref:
    branch: main
  secretRef:
    name: platform-deploy-key
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: infrastructure
  namespace: flux-system
spec:
  interval: 10m
  retryInterval: 2m
  timeout: 5m
  sourceRef:
    kind: GitRepository
    name: platform
  path: ./clusters/prod/infrastructure
  prune: true
  wait: true
---
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: apps
  namespace: flux-system
spec:
  interval: 10m
  retryInterval: 2m
  timeout: 5m
  dependsOn:
    - name: infrastructure
  sourceRef:
    kind: GitRepository
    name: platform
  path: ./clusters/prod/apps
  prune: true
  healthChecks:
    - apiVersion: apps/v1
      kind: Deployment
      name: web
      namespace: web
```

With `prune: true`, anything removed from Git is removed from the cluster, so the cluster never keeps objects that Git no longer describes. The `interval` is also the drift loop: on every reconcile kustomize-controller runs a server-side apply dry-run, and a hand edit to any field Git declares gets reverted. `retryInterval` retries a failed reconcile sooner than the normal interval. `dependsOn` holds the apps back until the infrastructure Kustomization is Ready, and because that one has `wait: true`, Ready means every object in it passed its health check.

If you'd rather the cluster didn't read the Git repository directly, CI can push the rendered manifests as an OCI artifact and an `OCIRepository` takes the place of the `GitRepository`. Flux image automation can also commit new image tags back to Git. Both are optional and the loop stays the same.

## Taking write access away

Flux on its own doesn't stop anyone. While engineers hold `cluster-admin` in production, a hand fix during an incident gets reverted at the next reconcile, and it isn't obvious to anyone why the fix stopped working. So human groups in production get the built-in `view` ClusterRole and nothing else:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: engineers-read-only
subjects:
  - kind: Group
    name: prod-engineers
    apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: view
  apiGroup: rbac.authorization.k8s.io
```

`view` can't read Secrets either, which is what you want. Write access moves to the repository: branch protection on `main`, at least one approving review, and CI that has to pass before merge. My gates are `kustomize build` for every overlay, schema validation with kubeconform, policy checks with Conftest or the Kyverno CLI, and a misconfiguration scan with Trivy or Checkov. CI never holds credentials for the production cluster. Flux runs inside it and pulls.

Write the break-glass path down before you need it, or the first bad incident tends to bring `cluster-admin` back. Mine is a separate group with write access, granted just in time (Entra ID PIM on Azure, a separately assumed IAM role mapped through EKS access entries on AWS), limited in time, with every use logged and looked at afterwards.

## Secrets

Plaintext secrets don't go in Git, which leaves two workable routes. SOPS encrypts the values in the repository, and kustomize-controller decrypts them at apply time through `spec.decryption` with `provider: sops`. External Secrets Operator keeps the values in AWS Secrets Manager or Azure Key Vault, and Git holds only an `ExternalSecret` that points at them. I use External Secrets: rotation happens in the vault and nothing sensitive sits in the repository history, encrypted or otherwise. Its CRDs are one more reason the infrastructure Kustomization goes first.

## During an incident

When on-call has to change something by hand, Flux will undo it. Suspend the Kustomization first:

```bash
flux suspend kustomization apps
# fix with break-glass access, then put the same change in a PR
flux resume kustomization apps
```

While it's suspended, new commits aren't applied and drift correction is paused. The fix has to be merged in Git before you resume, or Flux reverts it. For a single object, the annotation `kustomize.toolkit.fluxcd.io/reconcile: disabled` does the same job at a smaller scope. Put a time limit on any suspension and send a channel alert while one is active. A Kustomization left suspended for a week means Git no longer describes production.

## The order I roll it out in

1. Bootstrap Flux and give it one non-critical namespace, so teams see a merge turn into a deployment.
2. Bring the rest of the cluster under Flux one Kustomization at a time, infrastructure (CRDs, controllers, ingress) before apps. Run `flux diff kustomization` before each to see what would change.
3. Turn on pruning for each Kustomization once its inventory matches what's in Git.
4. Move humans to read-only in production, with the break-glass path written down and rehearsed.
5. Remove the old pipeline's cluster credentials.

## What tends to go wrong

### Drift fights

If a Deployment sets `replicas` in Git and an HPA or KEDA also scales it, every reconcile resets the count and the autoscaler pushes it back up. Leave `replicas` out of the manifest for anything an autoscaler owns. The same goes for any field another controller writes.

### CRD ordering

A custom resource can't be applied before its CRD exists, so the dry-run fails with `no matches for kind`. Keep CRDs and the controllers that own them in the infrastructure Kustomization and make apps depend on it, as above.

### Pruning surprises

Deleting a Kustomization that has `prune: true` deletes everything it applied. Moving a manifest from one Kustomization to another can delete and recreate the object if the old one reconciles first. For a Deployment that's a short blip. For a Namespace or a PersistentVolumeClaim it's data loss, so anything holding state gets `kustomize.toolkit.fluxcd.io/prune: disabled`.

The config above is the part you can copy. At ATG I also ran workshops and paired with developers so teams could ship through the new path themselves, and I'd set aside time for that on any rollout.
