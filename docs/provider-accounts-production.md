# Provider accounts and creation history deployment

This release changes the API and its bundled `/admin` panel. No Flutter release is required.

## Deploy

1. Back up PostgreSQL. Set `PROVIDER_KEYS_ENCRYPTION_KEY` to one persistent 64-character hex value in the production secret manager (generate with `openssl rand -hex 32`). Use the same value on every API/worker instance. Keep a secure copy with database recovery credentials; losing it makes managed keys unusable. Do not regenerate it during deploys.
2. Run `npm ci` and `npm run db:migrate` against the intended production database before starting the new code. Migration `0020_provider_accounts` is additive. Older history gets an unknown login-at-creation value instead of a guessed one.
3. Restart API/worker instances, check `/ready`, then sign in to `/admin`. Open **Provider API keys** and add each provider's accounts. Enter an account name, API key, optional secret, and priority (lower first). The first eligible key is marked **ACTIVE** for that provider. Provider routing in Settings still determines which provider is used first.
4. Refresh balances and confirm an eligible account for the selected routing. Do one controlled generation and inspect **Creation history**, its result, account, attempts and wallet charge. Live provider acceptance must be verified with your actual accounts; automated tests use mocks and spend no provider credits.

## Operation

- Existing environment keys continue working until the first managed account is added for that provider. Once managed accounts exist (even deleted ones), there is no automatic return to an environment key. This prevents disabling/deleting keys from unexpectedly reactivating a legacy credential. Add the existing environment key as a managed account if you want to retain it.
- An ACTIVE badge means the first eligible key for **new** jobs, not the only credential currently running jobs. In-flight jobs retain their original key. You can change priority, enable/disable, edit names, rotate credentials or delete accounts without changing a submitted job's polling credential.
- Deletion removes the account from the management list and new-job routing. Encrypted credential versions are retained for in-flight jobs/history; it is not credential erasure. Revoke keys in the provider dashboard only after their running jobs finish.
- Confirmed insufficient credits (`402`, Magic Hour `insufficient_credits`, YouCam `CreditInsufficiency`) mark a managed key exhausted and try the next eligible key. Invalid authentication marks it invalid. No additional app-wallet reservation is made. A key switch also works in forced-provider mode. After all its keys are unavailable, automatic routing can move to the other provider; forced routing refunds the job.
- Uncertain submissions, rate limits, policy errors and generic failures do not loop across keys. Existing cross-provider fallback behavior remains. Provider submission timeouts can still represent a job accepted upstream; inspect the recorded attempts before manually retrying.
- Balances are provider-reported snapshots, checked on creation/credential replacement or **Refresh**. They are not a reserved local balance and can change through website usage or concurrent jobs. A positive balance can still be too low for a particular generation. Exhausted/invalid keys stay unavailable until a successful refresh confirms a positive balance. Enable alone does not clear these states.
- Magic Hour's account endpoint can supply an email as the name when none was entered. YouCam names are entered manually. Optional secrets are encrypted and stored but are not sent: both current integrations use Bearer API keys.
- History includes guests, registered users, success/failure/refund status, source/result images when retained, provider/account/project, timestamps, credits, and failed attempts. Provider filters match either the current provider or prior attempts. Login-at-creation is captured for new jobs and remains unchanged when a guest later registers. Current email may be absent for guests/deleted accounts. Old jobs cannot reliably recover a missing original login state or unrecorded provider error.

## Verification

- `npm test` runs unit tests and migration-journal checks.
- For database integration tests, create a **fresh isolated PostgreSQL database**, migrate it with `NODE_ENV=test TEST_DATABASE_URL=<test-url> node migrate.js`, then run `PROVIDER_TEST_DATABASE_URL=<test-url> node --test tests/provider-accounts.integration.test.js`. Tests insert fixtures and must never point to production. They mock provider/image requests and test real worker/SQL behavior, key exhaustion, credential rotation, polling, completion, single charging, history and admin authorization.
- Rollback: restore the previous application version if needed, leaving the additive migration in place. Old code uses environment keys; configure those explicitly before rollback. Do not drop credential data or the encryption key while jobs still depend on them.
