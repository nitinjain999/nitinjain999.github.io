---
title: "What's new in platform-skills 2.0.0"
date: 2026-12-12
description: "What platform-skills is, why I wrote it, and what 2.0.0 changes: skills that load from a plain request and ask before they change anything, and six plugins for the Claude plugin directory."
tags: ["Claude Code", "MCP", "Platform engineering", "Open source", "Kubernetes"]
draft: false
image: /assets/blog/platform-skills-2-0/how-it-fits.svg
imageAlt: "Flowchart of a request in a Claude Code session. A plain request is matched against skill descriptions, the right skill loads from the installed plugin (the full platform-skills plugin with 60 skills, or one of six directory plugins holding 54), and it collects evidence read-only from systems such as GitHub, Kubernetes, Flux and AWS. It then shows its plan and asks before any commit, push, post or cluster change. Yes leads to a fix with validation and rollback that changes those systems; no leaves everything unchanged."
---

[platform-skills](https://github.com/nitinjain999/platform-skills) is my open-source handbook
for platform engineering, packaged as skills for AI coding agents. It covers Kubernetes, GitOps,
Terraform, CI/CD, AWS and Azure, security and observability. It runs in Claude Code, and the
same skills install into GitHub Copilot, Cursor and Codex. Version 2.0.0 is a major release
with breaking changes.

## Why I wrote it

General-purpose assistants give platform advice that reads well and then breaks when you apply
it. Tools move on, so the answer names an API version that has gone or a flag that no longer
exists, and rarely says what the change touches or how to undo it.

So I started writing down what goes wrong on real platforms, one workflow per skill. A skill
asks a few questions and collects evidence before it answers, and every answer includes the
blast radius, validation steps and a rollback plan. Each skill is a `SKILL.md` that points at
reference guides and examples, which the agent reads only when the task needs them.

My own guides go stale too. For 2.0.0 I read every skill against its tool's latest release and
made more than a hundred small corrections. `kubectl run --serviceaccount`, for example, was
removed in kubectl 1.24, and Kyverno 1.20 no longer runs legacy `ClusterPolicy` resources, so
the Kyverno skill now says to migrate before you upgrade.

## What changed in 2.0.0

Skills now load from a plain request. Say "address the review comments on my pull request" and
the triage skill loads without anyone typing `/platform-skills:triage`. I rewrote every
description as one line in a developer's words. Claude Code gives its skill listing 1% of the
context window and drops descriptions when it overflows, so they went from 21,351 characters
for 52 skills to 17,112 for 60, and a test keeps each at 300 or fewer.

Every skill now asks before it changes anything. It stops before the first step that commits,
pushes, posts to a pull request or issue, or changes a cluster, a cloud account or agent
settings. Cluster skills such as `karpenter` and `chaos` show the command first, then ask or
leave it to you to run.

The handbook is also split into six Markdown-only plugins for the Claude plugin directory, one
per domain: `platform-kubernetes`, `platform-gitops`, `platform-security`, `platform-cicd`,
`platform-cloud-ops` and `platform-devex`. Together they carry 54 of the 60 skills, without
scripts. The directory turned down 1.45.10 over credential reads, download-and-run
commands and a hook that approved tool calls, and 2.0.0 removes all of them. The other six
skills stay in the full plugin because they register hooks, render templates, read your AWS CLI
configuration or route across every domain.

Skills no longer install tools either. If `zizmor`, `checkov` or the Kubescape CLI is missing,
the skill stops and links the tool's install page. The `mcp` skill asks for your AWS profile
and region instead of reading `~/.aws/config`, and writes MCP servers to the project's
`.mcp.json`, where Claude Code reads them.

`/platform-skills:start` is new. It reads the repository's tracked files and proposes the three
to five commands worth running first, with the evidence for each. Seven more commands arrive as
Preview: `gcp`, `argocd`, `incident-response`, `dockerfile`, `gitlab-ci`, `cert-manager` and
`dev-setup`. They are first drafts and say so under their titles.

When a step turns out wrong or out of date, a skill now says so, carries on with the corrected
step and offers to report it. The draft issue leaves out your project's names, paths, account
IDs and secrets, and the skill files it only after you say yes.

## Two skills up close

In the directory edition, `triage` needs only `gh` and `git`. After one snapshot of the
review threads, it classifies each finding against the code and stops with a plan: the files to
change, the validation to run, the commit message, where it will push, and the replies. Then it
asks once, even if your request already said "fix and push", and the answers are yes, commit
only, or no. The fix is made in a detached worktree, so your checkout and any uncommitted work
stay as they are, and the commit runs your git hooks. The full plugin's helper script still
skips git hooks, and its plan says so before you agree.

2.0.0 also added corner cases to 54 of the 60 skills, about 280 rows, mostly as a table of what
you see, why, how to check and what to do. One from `karpenter`: after an upgrade to Karpenter
1.15, unhealthy nodes stop being replaced. Node Auto Repair now respects NodePool disruption
budgets under the reason `Unhealthy`, so a freeze budget of `nodes: "0"` with no `reasons`
blocks repair too. The skill reads the budgets with
`kubectl get nodepool <name> -o jsonpath='{.spec.disruption.budgets}'`, limits the freeze to
the other reasons and adds a separate budget for `Unhealthy`:

```yaml
spec:
  disruption:
    budgets:
      - nodes: "0"
        reasons: ["Empty", "Drifted", "Underutilized"]
```

## Installing it

In Claude Code:

```bash
claude plugin marketplace add nitinjain999/platform-skills
claude plugin install platform-skills@platform-skills
```

Then run `/platform-skills:start` in a repository with Kubernetes manifests, Terraform or CI
workflows. It calls no cluster or cloud account and changes nothing. The plugin has no hooks
and no MCP servers. Hooks live in `platform-guardrails`, an optional second plugin in the same
marketplace that adds session capture and an AI-governance policy gate.

For GitHub Copilot (VS Code, the Copilot CLI and the cloud agent), clone the repository and
run:

```bash
./install.sh --skills --copilot --target /path/to/your-project
```

There the commands are named `/platform-skills-<name>`. INSTALLATION.md in the repository
covers Cursor, Codex, updates and uninstalling.

Answers get better when you paste the manifest and the exact error text and say what end state
you want. If a skill does not load by itself in Claude Code, the listing is probably over its
budget, and typing the command works.

## What is still rough

The new corner cases and the Preview commands were written from vendor documentation. None of
them has been run against a live cluster, cloud account or CI system yet, and the new eval
suites have no published results. If a step is wrong for you, let the skill draft the issue,
or open one on [GitHub](https://github.com/nitinjain999/platform-skills/issues).
