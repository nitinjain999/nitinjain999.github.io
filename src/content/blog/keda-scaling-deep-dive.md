---
title: "KEDA on EKS: scaling on Dynatrace and AMP metrics, with a Cron floor"
date: 2026-06-18
description: "KEDA on EKS with Flux, scaling one Deployment on Dynatrace Metrics v2, Amazon Managed Service for Prometheus and a Cron floor: how the HPA picks the replica count, thresholds, scale-down, authentication and what happens when a metric source fails."
tags: ["KEDA", "Kubernetes", "EKS", "FluxCD", "Dynatrace", "Prometheus"]
draft: false
image: /assets/blog/keda/keda-architecture.svg
imageAlt: "Architecture of the KEDA demo on EKS. Dynatrace ActiveGate scrapes the nginx pods' exporter on port 9113 and sends the metric to Dynatrace, and the AWS managed scraper scrapes it every 60 seconds into Amazon Managed Service for Prometheus. The KEDA operator queries the Dynatrace Metrics v2 API with a token from a Secret that the sealed-secrets controller decrypts, and queries AMP with SigV4 through an IRSA role. It watches the ScaledObject and creates the HPA, which reads the external metrics from the KEDA metrics server every 15 seconds and scales the Deployment between 1 and 10 replicas. Flux applies all of it from Git."
---

CPU is a poor stand-in for load on a lot of services. For an nginx front end the number that tracks the work is open connections, and I had that number in two places: Dynatrace, through ActiveGate, and Amazon Managed Service for Prometheus (AMP), through the AWS managed scraper. So I built a demo on EKS that scales one Deployment on both, with a Cron trigger as a weekday floor, all applied by Flux.

My first write-up of this demo got some of the mechanics wrong. I've since checked everything here against the KEDA and Kubernetes docs, and the mistakes I made building it are listed at the end.

## The setup

The nginx pods expose `nginx_connections_active` through an exporter on port 9113. Dynatrace ActiveGate scrapes it and makes it queryable through the Dynatrace Metrics v2 API. The AWS managed scraper collects the same metric into an AMP workspace every 60 seconds. KEDA queries both, and the HPA that KEDA creates scales the Deployment between 1 and 10 replicas.

Flux applies all of it from Git: KEDA from a HelmRelease, the sealed-secrets controller, and the app's Deployment, ScaledObject and auth objects. The app's Kustomization depends on the infrastructure one, so the KEDA CRDs exist before Flux applies a ScaledObject. It also fills in the AMP workspace URL per cluster:

```yaml
apiVersion: kustomize.toolkit.fluxcd.io/v1
kind: Kustomization
metadata:
  name: keda-testing
  namespace: flux-system
spec:
  interval: 10m
  path: ./apps/keda-testing
  prune: true
  sourceRef:
    kind: GitRepository
    name: flux-system
  dependsOn:
    - name: infra-controllers   # installs KEDA and sealed-secrets
  postBuild:
    substituteFrom:
      - kind: ConfigMap
        name: cluster-vars      # AMP_WORKSPACE_URL for this cluster
```

Take `spec.replicas` out of the Deployment manifest. Flux applies the Deployment again on every reconcile, and if Git says `replicas: 2` it resets whatever count the HPA has just set. The Kubernetes docs give the same advice for any HPA: leave the field out and let the autoscaler own it.

## What KEDA does and what the HPA does

KEDA runs three components.

- The operator watches ScaledObjects, creates an HPA for each one (named `keda-hpa-<scaledobject-name>` by default) and checks every trigger once per `pollingInterval`. It scales the workload between zero and one replica, and it runs the cooldown before scaling back to zero.
- The metrics server serves `external.metrics.k8s.io`, the API the HPA reads trigger values from.
- The admission webhook validates ScaledObjects when they're applied. It rejects one whose target is already scaled by another HPA, so don't add your own.

Everything between one and N replicas is the HPA's job. The HPA controller syncs every 15 seconds by default and asks the external metrics API for each trigger's value. The KEDA metrics server then queries the scaler at that moment. So above one replica, the HPA's sync sets how fast you react, and `pollingInterval` mostly matters for the step up from zero. With `useCachedMetrics: true` on a trigger, the metrics server answers from a cache that the operator refreshes every `pollingInterval`. That's worth turning on for metric APIs that charge or rate-limit per query.

## The ScaledObject

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: nginx-keda-sample
  namespace: keda-testing
spec:
  scaleTargetRef:
    name: nginx-keda-sample   # the Deployment's metadata.name
  minReplicaCount: 1
  maxReplicaCount: 10
  pollingInterval: 15
  fallback:
    failureThreshold: 3
    replicas: 4
  advanced:
    horizontalPodAutoscalerConfig:
      behavior:
        scaleDown:
          stabilizationWindowSeconds: 60
  triggers:
    - type: dynatrace
      name: dt-connections
      authenticationRef:
        name: keda-trigger-auth-dynatrace
        kind: ClusterTriggerAuthentication
      metadata:
        metricSelector: 'nginx_connections_active:filter(eq("k8s.namespace.name","keda-testing")):splitBy():sum:last'
        from: now-5m
        threshold: "10"
    - type: prometheus
      name: amp-connections
      authenticationRef:
        name: aws-amp
        kind: ClusterTriggerAuthentication
      metadata:
        serverAddress: ${AMP_WORKSPACE_URL}   # set by Flux per cluster
        awsRegion: eu-north-1
        query: sum(nginx_connections_active)
        threshold: "20"
        ignoreNullValues: "false"
    - type: cron
      name: weekday-floor
      metadata:
        timezone: Europe/Stockholm
        start: 0 7 * * 1-5
        end: 0 19 * * 1-5
        desiredReplicas: "3"
```

`scaleTargetRef.name` is the `metadata.name` of the workload, which must be in the same namespace as the ScaledObject. The kind defaults to Deployment. My earlier post said it had to match the Deployment's app label. That was wrong, because labels play no part here. If the name is wrong, the ScaledObject reports `Ready: False` and `kubectl describe` tells you why. Flux still shows the Kustomization as applied, so check the ScaledObject itself.

`minReplicaCount` defaults to 0 and `maxReplicaCount` to 100, so set both. The maximum protects you from a metric that goes wrong. In the demo, Dynatrace reads 200 against a threshold of 10 and asks for 20 replicas. The cap holds it at 10.

`pollingInterval` defaults to 30 seconds. I use 15 in the demo.

The Prometheus scaler no longer takes `metricName`, which my demo still set. KEDA generates metric names itself now.

![The demo's ScaledObject, abridged and annotated: the manifest runs down the left, and beside each field a note on the right explains what it does. The notes cover the ScaledObject itself, scaleTargetRef, the minimum and maximum replicas, pollingInterval, cooldownPeriod (left unset), the HPA scale-down window, threshold and activationThreshold, and the Dynatrace, Prometheus on AMP and Cron triggers.](/assets/blog/keda/keda-scaledobject-fields.svg)

## From three metrics to one replica count

For each trigger, KEDA gives the HPA an external metric with an `AverageValue` target equal to the trigger's `threshold`. `AverageValue` is KEDA's default metric type. On every sync the HPA then works through these steps:

1. For each metric it computes `ceil(value / threshold)`. If the value is within 10% of the threshold times the current replica count, that metric keeps the current count instead. This is the HPA's tolerance.
2. It takes the largest of those counts.
3. It applies the stabilisation window. When scaling down, it uses the highest recommendation from the window. Scale-up has no window by default.
4. It applies the rate limits, then clamps the result to the minimum and maximum replica counts.

Here are the demo's numbers at one moment. Nginx is running 5 replicas, 10 load pods hold about 200 connections, and it's inside the Cron window. Dynatrace gives `ceil(200 / 10) = 20`, AMP gives `ceil(200 / 20) = 10` and Cron gives 3. The largest is 20. The scale-up limit from 5 replicas is the larger of +100% and +4 pods per 15 seconds, which is 10. The maximum is also 10, so the Deployment goes to 10.

![One HPA sync for nginx-keda-sample at 5 replicas. The KEDA metrics server serves the Dynatrace value 200 with threshold 10, the AMP value 200 with threshold 20, and the Cron trigger's desired 3. The HPA computes 20, 10 and 3 and takes the largest, 20. It then applies the stabilisation window, the scale-up limit of max(+100%, +4 pods) per 15 seconds and the maxReplicaCount of 10, and scales the Deployment from 5 to 10 replicas.](/assets/blog/keda/replica-decision.svg)

The scale-up policy also limits how fast the count climbs from low numbers. From one replica, adding four pods beats doubling, so the first step goes to 5. Fifteen seconds later, doubling to 10 is allowed. In the demo Dynatrace moves first, because AMP only gets a new sample every 60 seconds.

![Timeline of the demo. At baseline nginx runs 1 replica. With 5 load pods, about 100 connections, Dynatrace asks for ceil(100 / 10) = 10 while AMP lags behind its 60-second scrape, and the HPA steps the Deployment from 1 to 5 to 10. With 10 load pods, about 200 connections, Dynatrace asks for 20 and AMP for 10, and maxReplicaCount holds the Deployment at 10. After the load is removed, AMP's last sample holds until the next scrape. Once both triggers are idle and the 60-second window has passed, the replicas drop to the minimum of 1 in one step. The run is shown outside the Cron window, which would hold a floor of 3.](/assets/blog/keda/keda-scaling-phases.svg)

## Why the highest count wins

KEDA puts one external metric per trigger on the same HPA, and the HPA picks between them by taking the largest count. When every trigger measures the same workload, that's the right default. If Dynatrace says 5 pods and AMP says 8, then 8 pods satisfy both, and adding them would count the same connections twice.

The trigger that reads highest sets the count, so one that over-reads keeps you high even when the others are right, and scale-down waits until every trigger agrees. A lagging source makes that slower: after load drops, AMP's last sample holds the count up until the next scrape.

The HPA's 10% tolerance damps flapping. At 10 replicas with a threshold of 20, AMP has to read above 220 or below 180 before it changes anything. The tolerance is a kube-controller-manager flag, so on EKS you can't change it. Thresholds well above idle noise also help, because idle values then round to the minimum, and the scale-down stabilisation window smooths the way down.

If you need something other than the maximum, `advanced.scalingModifiers` takes a formula over named triggers with its own target, for example an average of two. For two views of the same metric, the maximum is what I want.

## Activation and scaling thresholds

Each trigger has two numbers. `threshold` is the target per replica that feeds the HPA formula. `activationThreshold` decides whether the trigger is active, and KEDA uses that only for the step between zero and one replica. The docs are explicit that with a `minReplicaCount` of 1 or more, the scaler is always active and the activation value is ignored.

In my demo notes I had set activation thresholds of 7 for Dynatrace and 10 for AMP, above the idle baseline of 3 to 6 keep-alive connections, and called them a noise filter. With `minReplicaCount: 1` they did nothing. At one replica and above, idle noise is dealt with by `threshold` and by the tolerance. An idle reading of 4 against a threshold of 10 rounds up to one replica.

Activation matters for scale-to-zero. With `minReplicaCount: 0`, KEDA keeps the workload at zero until a trigger's value goes above its `activationThreshold`, then scales to one and hands over to the HPA. If the two thresholds disagree, activation wins. With `threshold: 10` and `activationThreshold: 50`, a value of 40 leaves the workload at zero even though the HPA would want four replicas.

![The scale-to-zero loop with minReplicaCount 0, in lanes for the KEDA operator and the HPA. Every pollingInterval, 15 seconds here and 30 by default, the KEDA operator checks whether the trigger value is above activationThreshold 7. At 4 the workload stays at 0 replicas. At 100 KEDA scales it to 1 and the HPA takes over, computes ceil(100 / 10) = 10 and scales to 10 by way of 5. When the value drops to 4, the HPA scales back to 1 after its scale-down window, and after cooldownPeriod with no active trigger, KEDA scales to 0.](/assets/blog/keda/keda-scaling-lifecycle.svg)

## Scaling down

`cooldownPeriod` (default 300 seconds) is how long KEDA waits after the last active trigger before it scales from one to zero. It has no effect on scaling from N down to one, and with `minReplicaCount: 1` it has no effect at all. My demo set it to 60 and gave it credit for the faster scale-down. That came from the HPA setting below.

Scaling from N to one follows `advanced.horizontalPodAutoscalerConfig.behavior`, which KEDA copies into the HPA's `behavior` field. Without it, the HPA uses these defaults:

```yaml
behavior:
  scaleDown:
    stabilizationWindowSeconds: 300
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
  scaleUp:
    stabilizationWindowSeconds: 0
    policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
    selectPolicy: Max
```

The scale-down window is the setting that caught me out. The HPA remembers its recommendations for the last 300 seconds and, when scaling down, uses the highest of them. So after the load stopped, the demo stayed scaled up for five minutes. With `stabilizationWindowSeconds: 60` it comes down about a minute after the metrics do. The metrics have their own lag, because AMP only gets a new sample every 60 seconds.

The default scale-down policy allows removing every pod above the minimum in a single 15-second period, so once the window passes, 10 replicas can drop straight to 1. If that's too sharp for a service, add a policy such as two pods per 60 seconds.

## The Cron floor

The Cron scaler holds a replica count inside a time window. Inside the window it asks the HPA for exactly `desiredReplicas`. Because the HPA takes the largest count, that acts as a minimum the metric triggers can still push above. Outside the window it stops lifting the count.

The floor only does something if `desiredReplicas` is above `minReplicaCount`. My demo's night floor asked for 1 replica on a ScaledObject whose minimum was already 1, so it changed nothing. The version above holds 3 replicas on weekdays from 07:00 to 19:00. Set `timezone` to an IANA name such as `Europe/Stockholm` so the window follows local time, summer time included. `start` and `end` must differ. The Cron scaler holds a level for a window. For a recurring job, use a CronJob or a ScaledJob.

## Authentication

Both triggers use a `ClusterTriggerAuthentication`, so one auth object serves every namespace. A ClusterTriggerAuthentication reads secrets from KEDA's own namespace (`keda` by default), while a TriggerAuthentication reads them from its own namespace, so the Dynatrace token lives in `keda`.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ClusterTriggerAuthentication
metadata:
  name: keda-trigger-auth-dynatrace
spec:
  secretTargetRef:
    - parameter: host
      name: dt-keda-token
      key: host
    - parameter: token
      name: dt-keda-token
      key: token
---
apiVersion: keda.sh/v1alpha1
kind: ClusterTriggerAuthentication
metadata:
  name: aws-amp
spec:
  podIdentity:
    provider: aws
    identityOwner: keda
```

### Dynatrace: a token in a SealedSecret

The token needs the `metrics.read` scope. I seal it with kubeseal and commit the SealedSecret. Flux applies it, and the sealed-secrets controller decrypts it into an ordinary Secret in `keda`. By default a SealedSecret is bound to its name and namespace, so seal it as `dt-keda-token` in `keda`.

```bash
kubectl create secret generic dt-keda-token -n keda \
  --from-literal=host=https://<env-id>.live.dynatrace.com \
  --from-literal=token="$DT_TOKEN" \
  --dry-run=client -o yaml \
| kubeseal --controller-namespace flux-system --format yaml > dt-keda-token.sealedsecret.yaml
```

Two host mistakes cost me time. The host has to include the scheme, because without `https://` KEDA fails with `unsupported protocol scheme ""`. It also has to be the `live.dynatrace.com` environment URL. The Metrics v2 API isn't served on `apps.dynatrace.com`, and the 404 you get looks like an auth problem.

### AMP: IRSA and no secret

AMP takes SigV4-signed requests. With `provider: aws`, KEDA signs them with the operator's own AWS identity, so there's no key to store or rotate. I give the `keda-operator` service account an IAM role through IRSA in the HelmRelease values. The role needs `aps:QueryMetrics` on the workspace, and `awsRegion` in the trigger tells KEDA which region to sign for. EKS Pod Identity also works: associate the role with the same service account instead of annotating it. The older `aws-eks` provider is deprecated and goes away in KEDA v3.

```yaml
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: keda
  namespace: keda
spec:
  interval: 1h
  chart:
    spec:
      chart: keda
      version: "2.21.x"
      sourceRef:
        kind: HelmRepository
        name: kedacore
        namespace: flux-system
  values:
    podIdentity:
      aws:
        irsa:
          enabled: true
          roleArn: arn:aws:iam::111122223333:role/keda-operator
```

## When a metric source fails

Without a `fallback` block, a scaler error means the HPA can't get that metric. The HPA then skips any scale-down the other metrics suggest, though it can still scale up if another metric asks for more. If every metric fails, it holds the current count. That's safe, but it can leave you scaled up for as long as the outage lasts.

With `fallback`, KEDA counts consecutive failures for each scaler. Once a scaler passes `failureThreshold`, KEDA stops returning an error and returns threshold × `fallback.replicas`, which makes the HPA compute exactly `fallback.replicas` for that trigger. The healthy triggers still count, so the result is the larger of the fallback and what they ask for. `fallback.behavior` (default `static`) can instead keep the current count, or take the higher or lower of the two. Fallback works only on ScaledObjects and doesn't apply to CPU or memory triggers.

An empty result is easier to miss than an error. By default the Prometheus scaler treats an empty query result as 0 (`ignoreNullValues: true`). My first AMP query filtered on a `namespace` label that my scrape job didn't add. It matched nothing, returned 0 and asked for the minimum without raising any error. With `ignoreNullValues: "false"`, an empty result counts as an error, the fallback applies and the problem shows up.

Dynatrace can also go wrong without an error. If the selector returns more than one series, KEDA logs a warning and uses the first one. My original selector ended in `:sum:fold` with no `:splitBy()`. In Dynatrace, `:sum` aggregates within each time slot and doesn't merge series, which `splitBy()` with no arguments does. The selector above merges the pods with `:splitBy():sum` and takes the latest minute with `:last`.

These three commands show what the HPA sees:

```bash
kubectl get scaledobject nginx-keda-sample -n keda-testing                 # READY, ACTIVE, FALLBACK
kubectl get hpa keda-hpa-nginx-keda-sample -n keda-testing -o yaml         # status.currentMetrics: one entry per trigger
kubectl describe hpa keda-hpa-nginx-keda-sample -n keda-testing            # conditions and scaling events
```

## What the demo taught me

All of these happened while I was building this setup.

1. **The Dynatrace trigger never fired.** `from` defaults to `now-2h`, and my selector ended in `:fold`, which collapses the whole window into one value. A few minutes of load inside two hours of idle barely moved it. Use a short `from`, and end the selector in `:last` if you want the current value.
2. **The AMP metric was always 0.** The query filtered on a namespace label the scrape job didn't add. Check which labels a series actually has before you filter on them, and set `ignoreNullValues: "false"`.
3. **Replicas moved between 1 and 2 at idle.** I raised `activationThreshold` above the idle baseline, but with `minReplicaCount: 1` KEDA ignores it. At one replica and above, idle noise is handled by `threshold`, the tolerance and the stabilisation window.
4. **Scale-down took five minutes.** That was the HPA's default 300-second scale-down window. Set `stabilizationWindowSeconds` under `advanced`.
5. **`unsupported protocol scheme ""`.** The sealed host had no `https://`. I resealed it with the full URL.
6. **A 404 on every Dynatrace call.** The host was `apps.dynatrace.com`. Metrics v2 lives on `live.dynatrace.com`.
7. **`400 Bad Request: Illegal transform operator :sum`.** I had used `:sum` on a `.count` metric that doesn't support it. Each metric supports its own set of aggregations, listed in the `aggregationTypes` field of its descriptor.
8. **AMP stayed at idle under load.** My `wget` load requests finished in well under a second, and a gauge sampled every 60 seconds only sees connections that are open at that instant. Holding each connection open for 20 seconds with `nc` made the load visible. Real traffic behaves the same way: a 60-second scrape of a gauge misses short bursts.
