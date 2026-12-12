---
title: "Account vending in minutes"
date: 2026-12-12
description: "How our own Terraform modules turn a pull request into a new, baselined account in a 40+ account AWS organisation."
tags: ["AWS", "Terraform", "Landing zones", "Organizations", "SCPs"]
draft: false
image: /assets/blog/account-vending-in-minutes/account-vending.svg
imageAlt: "Diagram of the account vending flow. A pull request adds an account file, GitHub Actions runs terraform plan with OIDC, the platform team reviews and merges, and terraform apply runs our own Terraform modules as a pipeline role in the management account. The account module asks AWS Organizations to create payments-prod in the Prod OU under Workloads, and the baseline module assumes a role inside the new account. IAM Identity Center assigns permission sets, the network account in the Infrastructure OU shares an IPAM pool and the Transit Gateway through RAM, the log archive account collects CloudTrail and Config logs, and the audit account in the Security OU auto-enables Security Hub and GuardDuty. SCP badges show policies on the root and on the Infrastructure, Workloads, Sandbox and Suspended OUs."
---

New AWS accounts used to take a ticket. In a 40+ account AWS organisation we built the landing zone from Terraform modules we wrote ourselves, and new accounts now arrive in minutes through account vending. The config below is how I'd write it today.

## The OU layout

The OU tree comes first, because SCPs attach to OUs and every account inherits what sits above it. I keep it shallow:

- Security holds the log archive account, where CloudTrail and Config deliver, and the audit account, which runs the security services for everyone.
- Infrastructure holds the network account, which owns the Transit Gateway and VPC IPAM.
- Workloads is split into Prod and Non-prod.
- Sandbox accounts get no route to the internal network.
- Suspended has a deny-all SCP and holds accounts waiting to be closed.

The root carries only what must hold everywhere: no account can leave the organisation, and nothing runs outside the Regions we use. OUs add their own rules. Only the pipeline role can change the Transit Gateway or IPAM in Infrastructure, or the baseline settings in Workloads, and Sandbox accounts can't create Transit Gateway attachments.

SCPs never apply to the management account. That's your way out of a bad SCP, and the reason it runs nothing except Organizations, IAM Identity Center, the organisation trail and the pipeline role.

## How a request flows

A team asks for an account by opening a pull request that adds one small file:

```yaml
# accounts/payments-prod.yaml
ou: workloads-prod
owner: team-payments
cost_centre: cc-1234
budget_monthly_usd: 3000
vpc_netmask: 22
access:
  - group: payments-engineers
    permission_set: Developer
  - group: payments-oncall
    permission_set: ReadOnly
```

GitHub Actions runs `terraform plan` on the pull request, signing in with OIDC to a read-only role that trusts only the `pull_request` subject from that repository. Someone on the platform team reads the plan and approves. On merge, a second job assumes the apply role, which trusts only `ref:refs/heads/main`. No AWS keys are stored anywhere.

The apply runs as two Terraform root modules. The first runs in the management account and creates the account:

```hcl
resource "aws_organizations_account" "this" {
  for_each = local.accounts

  name              = each.key
  email             = "aws+${each.key}@example.com"
  parent_id         = local.ou_ids[each.value.ou]
  role_name         = "OrganizationAccountAccessRole"
  close_on_deletion = true

  tags = {
    Owner      = each.value.owner
    CostCentre = each.value.cost_centre
  }

  lifecycle {
    ignore_changes = [role_name]
  }
}
```

`role_name` is the admin role Organizations creates in the new account, trusted by the management account; I keep the default name. Organizations has no API to read the name back, so the provider docs say to ignore it in `lifecycle`. `parent_id` puts the account straight into its OU, so the OU's SCPs apply from the first minute.

The second module assumes that role in the new account and applies the baseline. It's a separate run because Terraform can't configure a provider for an account that doesn't exist at plan time.

## What the baseline sets up

Most of it wires the new account to things in other accounts.

- IAM Identity Center account assignments map the groups in the YAML file to permission sets.
- The VPC takes its CIDR from an IPAM pool (`ipv4_ipam_pool_id` and `ipv4_netmask_length` on `aws_vpc`), so address space comes from one place before you run out of /16s. The network account shares the Transit Gateway and the IPAM pools with the Workloads OU through RAM, so a new account sees both as soon as it lands in the OU. The new account creates the attachment, and the network account associates it with the prod or non-prod route table, which keeps non-prod traffic out of prod.
- Security Hub and GuardDuty run from the audit account as delegated administrator, with auto-enable for new members in every allowed Region, so the baseline doesn't touch them.
- AWS Config is the baseline's job: a recorder and delivery channel in every allowed Region, delivering to the log archive bucket, with global resources such as IAM recorded in one Region only so they aren't counted twice. The audit account is delegated administrator for Config, so the organisation's Config rules and the aggregator cover the new account without extra work.
- CloudTrail needs nothing per account. One organisation trail, created once in the management account, logs every member account to the log archive bucket, new ones included.
- EBS encryption by default is a per-Region setting, so with AWS provider v6 it's a `for_each` over Regions using the resource's `region` argument. The rest is S3 Block Public Access at account level, a budget that alerts the owning team, and `default_tags` on everything the baseline creates.

## Guardrails: preventive first

My order is preventive, then detective, then reactive. An SCP stops the API call; a Config rule or Security Hub finding only tells you afterwards. Before either, CI checks the Terraform plan with Checkov or OPA/Conftest, so most mistakes never reach AWS.

Two statements from the root SCP:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyLeavingTheOrganization",
      "Effect": "Deny",
      "Action": "organizations:LeaveOrganization",
      "Resource": "*"
    },
    {
      "Sid": "DenyOutsideAllowedRegions",
      "Effect": "Deny",
      "NotAction": [
        "acm:*",
        "budgets:*",
        "ce:*",
        "cloudfront:*",
        "health:*",
        "iam:*",
        "organizations:*",
        "route53:*",
        "sts:*",
        "support:*",
        "wafv2:*"
      ],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": {
          "aws:RequestedRegion": ["eu-north-1", "eu-west-1"]
        }
      }
    }
  ]
}
```

The `NotAction` list exempts global services whose calls land in us-east-1. I trimmed it here, so start from the full list in AWS's example and test it.

## What goes wrong

Closing accounts has limits. With `close_on_deletion = true`, deleting an entry closes the account, but only three closures can run at once and there's a cap per rolling 30 days. A closed account stays in the organisation, counting against your account quota, for the 90-day post-closure period. The Suspended OU makes that safe: move the account there first, so the deny-all SCP stops everything in it, then delete the entry.

Every account needs its own root email address, and a closed account's address can't be reused. Plus addressing on one mailbox the platform team owns (`aws+payments-prod@…`) works if your mail system delivers it, so check that before the first account.

SCPs have size limits that bite as the rules grow. An OU takes at most 10 directly attached SCPs and each policy at most 5,120 characters, so group related statements into one policy and let Terraform's `jsonencode` strip the whitespace.

SCP lockouts happen when one wrong condition key or missing exemption denies the pipeline role, or `sts:AssumeRole` for a whole OU. New SCPs go to a test OU with one sandbox account first, then Sandbox, Non-prod and Prod. Where an OU's SCP limits a change to the pipeline, name the pipeline role in `aws:PrincipalArn` and test that it still works before you promote the policy.

## What I'd do again

- The account request as a file in Git, reviewed like any other change. Git is the source of truth for which accounts exist and who can get into them, and nobody creates accounts in the console.
- Sharing the Transit Gateway and IPAM with OUs, so a new team needs no change in the network account.
- Delegated admin with auto-enable for the security services, which keeps the baseline short.
- OIDC with separate plan and apply roles, so there are no keys to rotate.
