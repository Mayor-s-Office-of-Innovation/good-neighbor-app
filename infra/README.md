# Infrastructure

Terraform is organized by environment roots and reusable modules. Each AWS account owns its own
remote **S3 backend with DynamoDB locking** in `us-west-2`:

- DEV account: bucket `good-neighbor-app-terraform-state`, lock table
  `good-neighbor-app-terraform-locks`, key `dev/terraform.tfstate`.
- PROD account: bucket and lock-table names are supplied by the `prod` GitHub Environment;
  application key `app/terraform.tfstate` and bootstrap key `bootstrap/terraform.tfstate`.

The PROD backend resources are declared in `infra/bootstrap/prod-state`; the application root does
not own or destroy its own backend.

## State backend protection

The DEV state bucket is managed outside the application environment root in the DEV AWS account.
On 2026-09-11, a read-only check with the owning account's
`nst-dev` profile confirmed that S3 versioning is `Enabled`:

```bash
aws s3api get-bucket-versioning \
  --bucket good-neighbor-app-terraform-state \
  --expected-bucket-owner "$AWS_ACCOUNT_ID" \
  --profile nst-dev
# { "Status": "Enabled" }
```

This is a dated verification of the externally managed DEV bucket, not a resource
owned by the application Terraform. Verify versioning again when changing backend ownership
or configuration; do not recreate it in an application root.

### One-time PROD backend bootstrap and state migration

Both workflows below are manual, accept dispatches only from `main`, use GitHub Environment
approval, and verify the exact AWS account before making changes. Terraform apply runs only in CI.
Each GitHub Environment must define the `AWS_ACCOUNT_ID` secret and the `AWS_REGION`,
`TF_STATE_BUCKET`, and `TF_LOCK_TABLE` variables. PROD must additionally define
`TF_STATE_LOG_BUCKET` and `TF_STATE_KMS_KEY_ALIAS`. The alias is resolved to the key ARN at runtime,
and every PROD backend initialization supplies that ARN as `kms_key_id`. These values are
deliberately not committed.
Set `TF_STATE_KMS_KEY_ALIAS` to `alias/good-neighbor-app-prod-terraform-state`.

1. Run **Bootstrap production Terraform backend**. It creates only the allowlisted KMS key, S3
   state and access-log buckets, and DynamoDB lock table in PROD, then immediately migrates its bootstrap state
   from the runner into `bootstrap/terraform.tfstate`. It refuses to run if the bucket or lock
   table already exists, so a partial failure must be inspected rather than blindly retried.
2. Record the exact version ID and lineage of the repaired DEV-hosted source object. The source is
   retained as rollback evidence; the migration does not delete it:

   ```bash
   aws s3api list-object-versions \
     --bucket "$TF_STATE_BUCKET" \
     --prefix prod/terraform.tfstate \
     --expected-bucket-owner "$AWS_ACCOUNT_ID" \
     --query 'Versions[?IsLatest].[VersionId,LastModified]' \
     --output table
   ```

3. Run **Migrate production application state** with that exact version ID and the expected
   lineage. The DEV job exports only that immutable S3 version. It rejects the file unless it has
   zero managed resources and contains only the known public DNS outputs and caller-identity data.
   The PROD job refuses to overwrite an existing destination, then writes the verified state to
   `app/terraform.tfstate`. Terraform may assign the fresh destination backend a new lineage; the
   workflow records both lineages and confirms the destination's zero-managed-resource invariant
   and exact non-sensitive DNS metadata inventory.
4. Run the normal production Terraform plan. Confirm it proposes the PROD application resources,
   including `goodneighbor.sf.gov`, and does not propose `gn.sf.gov` resources before approving an
   apply.

The temporary cross-job artifact is retained for one day. GitHub environment secrets provide a
different `AWS_DEPLOY_ROLE_ARN` in each job: the export job uses `dev`; the migration job uses
`prod`. Never use the DEV role to create or operate the PROD backend.

## Reading a dev plan before it applies

**Plan dev** (`plan-dev.yml`) shows what a deploy of the chosen branch would change, without
changing anything. Run it from the Actions tab; the summary lists the action and address of each
changed resource, and the names of the attributes an update changes. It publishes no values: this
repo is public, and the role can read Lambda environment values, so the plan's text stays on the
runner. Error text can quote state, so the Init and Plan steps print only:

- each error or warning's level (`error` or `warning`);
- its resource address, with any `[...]` key cut (plan only);
- its relative `.tf` file and line, where Terraform gives them;
- its AWS error class, such as `AccessDenied`;
- the provider versions init chose, and any lock file change. A version that doesn't look like a
  release shows as `(version withheld)`.

Init makes one attempt, with no retry, so re-run Plan dev after a network error such as a registry
reset.

When a step fails, a fixed line on how to read these follows. Config errors, such as a typo or an
invalid argument, reproduce with a local plan on dev credentials. A permission failure shows the
denial class but not the action it was denied; find the action from the class and the resource
address. It uses the read-only role in `infra/modules/app/plan-role.tf`, through a `dev-plan`
GitHub Environment that holds the secrets `AWS_ACCOUNT_ID` and `AWS_PLAN_ROLE_ARN` (the
`terraform_plan_role_arn` output), and the variable `AWS_REGION`.

When provisioning is enabled, copy `PROVISIONING_VERCEL_OIDC` from `dev` to `dev-plan` so
the plan uses the same Vercel trust configuration as deployment.
Leave it unset in both environments while provisioning is disabled.

**Before creating `AWS_PLAN_ROLE_ARN`, give the `dev-plan` Environment required reviewers.** The
role can read the dev state file, which holds secrets such as the support origin token, and Lambda
environment values. Any run of a job in `dev-plan` can assume it, from any branch, and a branch can
edit the workflow or add Terraform that runs its own code in that job. So a maintainer approving
each run, after checking the branch, is the only gate. Turn on **Prevent self-review** too, so
whoever started a run can't approve it. `npm ci` and the Lambda build run in a job
with no `id-token` permission, which stops a package script from taking the role, but not a
branch's own changes.

It skips the cost-tag state step in `deploy.yml`, because that writes state. The plan also shows
the Cognito email key policy changing to name the plan role, since its
`AllowDeployRoleCreateCognitoGrant` statement names whoever runs Terraform; a deploy from
`deploy.yml` won't make that change.

The first plan may fail with AccessDenied while refreshing the CloudWatch Omni access grants
(`omni.tf`), because `ReadOnlyAccess` may not cover that service. The log shows the error class
and resource address but not the action, so work out the action from that `omni.tf` resource
and add it to the `plan` policy in `plan-role.tf`.

## Reading a prod plan before it applies

**Plan prod** (`plan-prod.yml`) does the same for production. `deploy.yml` plans and applies in
one job, so this is the only way to read a production plan first. Use it before a risky release
and after a Terraform state repair (see
[the Terraform failure runbook](../docs/runbooks/terraform-failure.md)). It prints the same
filtered summary as Plan dev and never takes the state lock.

It needs a `prod-plan` GitHub Environment, set up once:

1. Create the Environment with **required reviewers** and **Prevent self-review** on, for the
   reasons given above for `dev-plan`. Limit its deployment branches and tags to `main` and the
   release tag pattern.
2. Give it the variables `AWS_REGION`, `TF_STATE_BUCKET`, `TF_LOCK_TABLE` and
   `TF_STATE_KMS_KEY_ALIAS`, with the same values as the `prod` Environment, and the secret
   `AWS_ACCOUNT_ID`.
3. Deploy to production once. `deploy.yml` passes the state bucket, key alias and lock table to
   Terraform, which creates the read-only role and lets it decrypt the state through S3 only.
   The role can read one item in the lock table: the state's checksum. So a plan refuses a
   state whose checksum is wrong, as a deploy does.
4. Set the secret `AWS_PLAN_ROLE_ARN` to the `terraform_plan_role_arn` output of that deploy.

The first run has the same risks as the first Plan dev: an AccessDenied while refreshing a
service `ReadOnlyAccess` does not cover means adding that action to the `plan` policy in
`plan-role.tf`.

## Production DNS bootstrap

The **Provision goodneighbor.sf.gov DNS zone** and
**Provision goodneighbor-compliance.sf.gov DNS zone** workflows must be dispatched from `main`.
Each checks out the immutable commit recorded by that dispatch. The `prod`
GitHub Environment is the external enforcement boundary: its selected-ref
policy allows the `main` branch and the existing `v*` release tags, with required
reviewer approval retained. Other branches and tags are rejected. The DNS
workflow itself rejects tag dispatches; release tags remain available to the
normal production release workflow. Merging to `dev` does not run this workflow.

The DNS-only plan includes the hosted zone, DNSSEC signing and its asymmetric
KMS key, plus query logging to an encrypted CloudWatch log group in `us-east-1`
with 365-day retention. The workflow allowlist permits only those eight resources
and only create/no-op actions, with one recovery exception: Terraform may replace
the corresponding `aws_route53_hosted_zone_dnssec` resource after a failed initial
signing attempt leaves that toggle resource tainted and `NOT_SIGNING`. This exception is
safe only before DT publishes the parent DS record; it does not replace the hosted
zone, KMS keys, or key-signing key. Other changes to existing resources require a
normal reviewed infrastructure deployment.

After applying, provide DT all four `goodneighbor_dns_name_servers`. Once
delegation and zone signing are confirmed, coordinate publication of
`goodneighbor_dnssec_ds_record` in `sf.gov` to establish the DNSSEC chain of
trust. Signing alone does not establish that parent trust. The workflow summary
reports both outputs.

For the admin app, use the equivalent `admin_dns_name_servers` and
`admin_dnssec_ds_record` outputs reported by its workflow. This bootstrap creates
only the delegated `goodneighbor-compliance.sf.gov` zone and its DNS controls.
Once DT delegation resolves publicly, the normal production deployment manages
the dashboard hostname through `admin-hostname.tf`: a DNS-validated ACM
certificate in `us-east-1`, CAA authorization for Amazon (wildcard issuance
disabled), and A/AAAA aliases to the existing admin CloudFront distribution.
The production module inputs also add the hostname to Cognito callback/logout
URLs and evidence-bucket CORS origins. The frontend uses `location.origin` for
OAuth redirects and same-origin API calls, so no separate frontend URL setting
is needed. DEV retains its existing CloudFront dashboard URL and configuration.

Deploy this configuration through **Deploy** (`deploy.yml`, environment `prod`)
from the reviewed `main` commit, or through the normal production release.
The DNS bootstrap workflow does not deploy the hostname. Review the CI plan for
the certificate and validation record, CAA and A/AAAA records, admin CloudFront
alias/certificate, Cognito callbacks/logout URLs, and S3 CORS additions. It must
not replace the hosted zone or DNSSEC keys. Keep the ACM validation record for
automatic renewal.

After deployment, verify `https://goodneighbor-compliance.sf.gov/` and
`/auth/callback` serve the dashboard over HTTPS, HTTP redirects to HTTPS, and
unauthenticated `/admin/v1/session` returns a JSON authorization error. Complete a
Cognito login/logout and an evidence upload with an authorized test account;
verify the existing DEV dashboard URL still works. The custom hostname inherits
the admin distribution's WAF, TLS 1.2 minimum, CSP, and HSTS policy.

DNSSEC completion is a separate DT handoff: publish the exact current
`admin_dnssec_ds_record` as a DS record for `goodneighbor-compliance.sf.gov` in
the parent `sf.gov` zone. Check that public DS resolution matches the active
Route 53 KSK; signing in Route 53 alone does not establish the parent trust.
End-to-end validation also requires `sf.gov` to be signed and its DS record to
be published in `.gov`. Coordinate that prerequisite with DT; child DS records
alone cannot complete an otherwise unsigned parent chain.

The earlier `gn.sf.gov` hosted zone and its DNS controls remain in the DEV
account pending a separately reviewed retirement. They are deliberately absent
from the PROD Terraform root and PROD state: production workflows must not
recreate or manage them. Their name servers are not valid for
`goodneighbor.sf.gov`.

The PROD root does not read DEV Terraform state. The public DEV delegation name
servers and SES Easy DKIM tokens are explicit, validated PROD inputs. When DEV
rotates either value, update the corresponding PROD input through a reviewed
handoff before applying the parent-zone records.

The production provider app is served canonically from `goodneighbor.sf.gov`.
During the hostname transition, `goodneighborsf.org` remains a second alias on
the same production CloudFront distribution. The legacy `goodneighborsf.org`
hosted zone also continues to own the `dev.goodneighborsf.org` delegation and
the SES DKIM records for `codes@goodneighborsf.org`; do not remove that zone when
the legacy production web alias is eventually retired.

Production Terraform declares CAA records at `goodneighbor.sf.gov` and
`goodneighborsf.org`, matching the compliance dashboard's policy: permit
`amazon.com` for non-wildcard certificate issuance and deny wildcard issuance.
The provider certificate depends on these records. Media subdomains and the
delegated `dev.goodneighborsf.org` domain inherit the policy unless they publish
their own CAA records; their current app and media certificates use Amazon and
are non-wildcard. Before introducing another certificate authority or a wildcard
certificate, review the applicable CAA policy. Deploy CAA changes through the
normal production CI plan and approval, then verify public DNS for both roots
and check inherited coverage for their active subdomains.

The DNSSEC key uses `ECC_NIST_P256` / `SIGN_VERIFY`, as required by Route 53.
KMS automatic rotation is unsupported for this asymmetric key (the resource's
single Checkov rotation exception documents this limitation). Rotate using a
coordinated Route 53 KSK and parent DS rollover with DT; never disable or remove
the old signing key while the parent still references it. The query-log
encryption key is symmetric and has automatic rotation enabled.


```text
infra/
  bootstrap/
    prod-state/ # one-time PROD-owned backend root
  environments/
    dev/     # env root: backend "s3" + providers (aws, aws.us_east_1) + module "app"
    prod/
  modules/
    app/     # shared resources, keyed on ${local.name_prefix} (good-neighbor-app-<env>)
```

## Providers — the two-region requirement

Each env root configures **two AWS providers** and passes both into the `app` module:

- the default provider (`var.aws_region`, `us-west-2`) for everything, and
- an aliased **`aws.us_east_1`** provider — **required** because the frontend's
  `aws_wafv2_web_acl` is `scope = "CLOUDFRONT"`, and CloudFront-scoped WAF ACLs **must** be created
  in `us-east-1` regardless of the app's region. The module declares
  `configuration_aliases = [aws.us_east_1]` and pins `provider = aws.us_east_1` on the WAF ACL.

Omitting the `aws.us_east_1` provider (or dropping it from the module's `providers = { … }` map)
fails on first apply.

## Building the first Insights snapshot

The projection Lambda runs after each analytics convert, every 6 hours. Until one finishes,
Insights says its data isn't ready, and the same happens after a `CONTRACT_VERSION` bump, because
readers refuse the older snapshot. To avoid the wait, start a build once by hand after the deploy,
with credentials that may invoke the function:

```bash
aws lambda invoke --function-name good-neighbor-app-<env>-analytics-projection \
  --invocation-type Event /dev/null
```

Then check its log group for an `InsightsProjectionPublished` line. The
`insights-projection-stalled` alarm fires right after each first deploy, since it has no data yet;
this build clears it.

## What the module provisions

DynamoDB (SSE-KMS, PITR, Streams), the SQS submissions queue + DLQ, the S3 upload + frontend +
access-log buckets, a KMS CMK (with CloudFront-service and CloudWatch-Logs-service grants), Cognito,
the **CloudFront distribution** serving the private frontend bucket via OAC, **API Gateway v2 + the
api/worker Lambdas** (least-privilege IAM, X-Ray, event-source mapping), and a Secrets Manager
secret for the analyzer API key (value set out-of-band). The deploy job (`.github/workflows/deploy.yml`)
bundles the Lambdas before `terraform plan`, then after apply builds/syncs the frontend and
invalidates the env's CloudFront distribution.
