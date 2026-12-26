# Automatic resolution proof

The background status/outbox stream consumer sends newly completed clear
perimeter checks to the auto-proof SQS queue. Its dedicated worker runs at
most two jobs concurrently, prepares photos in memory and sends pairs only to
`POST /v1/auto-proof`. It never calls the duplicate endpoint or touches the
duplicate queue, prepared cache, comparison pacer or result records. The proof
worker only attaches evidence to already completed tasks. See the
[resolution proof rules](../dynamodb-data-model.md#resolution-proof).

## Site rollout

Dev enables automatic proof for all sites through `infra/environments/dev/terraform.tfvars`.
For a production pilot, keep the global switch off and list only the verified
production site ID in `infra/environments/prod/terraform.tfvars`. Development
seed IDs can differ from production IDs for the same address.

```hcl
enable_auto_proof   = false
auto_proof_site_ids = ["demo-site"]
```

Setting `enable_auto_proof = true` enables every site regardless of the list.
To stop all new work set it to false and clear the list. Deploy changes through CI.
The dispatcher and worker each evaluate the site. The queue stays connected so
the worker acknowledges disabled jobs without reading photos or calling the model.
Already running invocations may finish. Existing proof, Undo and manual proof
remain available. Enabling a site does not scan historical checks.

## Deployment

1. Deploy the analyzer first. Verify AutoProofFn has four reserved slots,
   Nova Pro and Rekognition DetectText access and its own usage plan (one
   request per second, burst two). Each proof worker spaces request starts
   two seconds apart. The app accepts positives only from the screened
   `litter-resolution-ocr-v1` contract. Older analyzer versions leave proof
   to staff.
   Duplicate requests retain their own key, plan, function and configured model.
2. Provision the app infrastructure via CI with the default switches. The
   queue and secret are created before the first site is enabled.
3. Use the analyzer's `AutoProofCallerApiKeyId` output to identify the key.
   Provision its value out of band in the matching environment's
   `<name-prefix>-auto-proof-key` Secrets Manager secret. Never copy a key
   into Git, Terraform variables, state, tickets or logs. Enable the pilot
   through CI. The duplicate detection switch is independent.
4. Verify with a fresh litter pickup and a later clear photo of the same
   view. History should show “Proof added automatically”. Undo restores Add proof. Also check
   a different clean location and a repeat of a still-present issue.

Malformed proof model output leaves manual proof available. Transport errors
and throttles retry on the proof queue only. The stage alarm topic receives a backlog
alert when the oldest waiting message exceeds 15 minutes in two consecutive
five-minute periods. Check queue depth, worker errors and throttles, and analyzer
latency. Waiting messages expire after four days even if they never reach
the dead-letter queue. After five receives, redrive only to
the proof queue after correcting the cause. If dispatch fails, the status worker
logs `Auto-proof enqueue failed` and continues. That check may need manual proof.
Both systems still use the same site data store, object storage and regional account limits.

## Local

Run the analyzer's `scripts/serve-image-comparisons.mjs` in a separate process
with `AUTO_PROOF_ONLY=true` and a fresh private `COMPARISON_KEY_FILE`. It
uses port 4185 and requires Bedrock and Rekognition DetectText permissions.
Set `AUTO_PROOF_ENABLED=false` and `AUTO_PROOF_SITE_IDS=demo-site`
(substitute the exact ID, comma-separated for multiple sites). Set the proof
queue URL, base URL and API key from the app's `.env.example` in the local environment
with the generated key. Run `npm run dev` and `npm run dev:frontend`. The
proof process baselines existing checks before watching new completions.
The optional duplicate adapter remains on port 4184 with a different key.
