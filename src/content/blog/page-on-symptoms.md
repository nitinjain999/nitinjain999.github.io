---
title: "Page on symptoms"
date: 2026-12-12
description: "How I decide what wakes someone up: SLO burn-rate alerts for customer impact, a channel for everything else, and a regular look at pages nobody acted on."
tags: ["Observability", "SLOs", "Alerting", "Prometheus", "Datadog", "On-call"]
draft: false
image: "/assets/blog/page-on-symptoms/alert-routing.svg"
imageAlt: "Diagram: latency (requests slower than target) and error signals feed a Prometheus SLO burn-rate rule for a 99.9% SLO over 30 days, and cause signals such as saturation, a disk at 80% or a single pod restart feed threshold cause alerts. Prometheus sends the alerts to Alertmanager, which routes on the severity label. A fast burn, 14.4 times over 1 hour and 5 minutes or 6 times over 6 hours and 30 minutes, has severity=page and pages on-call through PagerDuty. Everything else, slow burns and cause alerts, goes to a Slack team channel or a ticket."
---

I alert on symptoms and page only on customer impact. Everything else goes to a channel.

A symptom is something a user would notice: requests failing, or requests getting slow. A cause is one of the many things that might lead there, such as a disk filling up or a pod restarting. Causes are worth knowing about. They're rarely worth waking someone for, because most of them never turn into a symptom, and the ones that do show up in the symptom alert anyway.

## From thresholds to error budgets

A static threshold like "error rate above 1% for five minutes" pages too often on short spikes and too late on a slow leak. An SLO is a better measure. Take 99.9% of requests succeeding over 30 days. The error budget is the other 0.1%, about 43 minutes of full outage a month. Burn rate is how fast you're spending it: at a burn rate of 1 the budget runs out in exactly 30 days, and at 14.4 you spend 2% of it in one hour. Latency works the same way once you count any request slower than the target as bad.

The Google SRE Workbook's chapter on alerting on SLOs recommends two paging conditions and one ticket condition for a 99.9% SLO:

| Burn rate | Long window | Short window | Budget spent | Action |
|---|---|---|---|---|
| 14.4 | 1 hour | 5 minutes | 2% | Page |
| 6 | 6 hours | 30 minutes | 5% | Page |
| 1 | 3 days | 6 hours | 10% | Ticket |

Both windows have to be over the line before anything fires. The long window shows the burn is real. The short window, 1/12 of the long one, lets the alert reset a few minutes after the problem stops, instead of firing for another hour while the long window drains. Datadog's burn-rate documentation gives the same 14.4 and 6 for a 30-day target, and suggests 3 over 24 hours for the slower tier.

## The rule

In Prometheus I record the error ratio for each window, then alert on the pairs.

```yaml
groups:
  - name: api-slo
    rules:
      - record: job:slo_errors_per_request:ratio_rate1h
        expr: |
          sum by (job) (rate(http_requests_total{job="api", code=~"5.."}[1h]))
          /
          sum by (job) (rate(http_requests_total{job="api"}[1h]))
      # same recording rule for 5m, 30m and 6h

      - alert: APIErrorBudgetBurn
        expr: |
          (
            job:slo_errors_per_request:ratio_rate1h{job="api"} > (14.4 * 0.001)
            and
            job:slo_errors_per_request:ratio_rate5m{job="api"} > (14.4 * 0.001)
          )
          or
          (
            job:slo_errors_per_request:ratio_rate6h{job="api"} > (6 * 0.001)
            and
            job:slo_errors_per_request:ratio_rate30m{job="api"} > (6 * 0.001)
          )
        labels:
          severity: page
        annotations:
          summary: "api is burning its 30-day error budget too fast"
          runbook_url: "https://runbooks.example.com/api-error-budget"
```

There's no `for:` clause. The short window already does that job. Alertmanager routes on the `severity` label, and only `severity="page"` reaches the pager. Everything else falls through to the team channel:

```yaml
route:
  receiver: team-slack
  group_by: [alertname, job]
  routes:
    - receiver: oncall-pagerduty
      matchers:
        - severity="page"
```

In Datadog the same thing is an SLO burn-rate monitor (monitor type `slo alert`) on a metric-based SLO, with a second monitor for the 6-hour pair:

```text
burn_rate("<slo_id>").over("30d").long_window("1h").short_window("5m") > 14.4
burn_rate("<slo_id>").over("30d").long_window("6h").short_window("30m") > 6
```

I also keep the remaining budget on a dashboard the team looks at. When it's down to 20%, they should know from the dashboard, before an incident review tells them.

## What goes to a channel

Cause alerts still fire. They post to the team channel, and a disk at 80% becomes a ticket if it keeps growing. A single pod restart needs nothing urgent: Kubernetes has already restarted it and the other replicas carried the traffic. If every replica is crash-looping, users see errors, and the SLO alert pages for that. CPU, memory and queue depth sit on dashboards and post to the channel when they cross a line. Slow burns from the ticket tier land here too, for someone to pick up during working hours.

For the cause monitors in Datadog I suppress noise at the monitor: evaluation windows long enough that a 30-second spike doesn't trigger, and recovery thresholds so a value sitting on the line doesn't flap. Dynatrace Davis helps once you've been paged. It groups related anomalies into one problem and points at a likely root cause. Traces that run from the edge through the service to the database answer the same question for a single slow request.

## Reviewing pages nobody acted on

Every page should end with someone doing something. Once a week, or at the on-call handover, I go through the pages that fired and ask two things about each one: was there customer impact, and did anyone have to act? A page that fired with no action gets deleted, moved to the channel, or given a window or threshold that only fires when someone would act. The same review catches the opposite case, an incident customers noticed before anything paged, which usually means a missing SLI.

For any new alert I ask what the person on call would do if it fired at night. If the honest answer is "look at it in the morning", it goes to the channel.
