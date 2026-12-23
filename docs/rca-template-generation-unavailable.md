# RCA: Newly uploaded templates returned `TEMPLATE_UNAVAILABLE`

**Incident:** Image generation failed for templates added through the admin category and folder upload flows.  
**User-visible error:** `409 TEMPLATE_UNAVAILABLE` — “This template is not available yet.”  
**Cause:** Upload flows saved the image as a preview only, while generation required a separate garment reference.

## What happened

The admin upload routes created an active template, uploaded its image to private Cloudinary storage, and inserted a `template_images` row with `kind = 'preview'`. They updated `preview_image_url` to show that image in the app. They did not create a garment reference record or populate `templates.garment_image_path`.

The generation endpoint checked `garment_image_path` before reserving credits or starting a provider job. For these newly uploaded templates that field was empty, so it returned `TEMPLATE_UNAVAILABLE`. Provider fallback was not involved because no provider request had started.

## Why it appeared to work before

This was a latent mismatch in the original implementation, rather than a recent deletion of image data. Existing templates that had a valid HTTPS `garment_image_path` continued to work. Templates added through the bulk upload flow had only a preview and failed when selected.

The preview was visibly present in the catalog, which made the template look complete even though it could not be generated.

## Commit history

- [`ef42e77` — “First phase done” (2026-11-15)](https://github.com/SaurabhKumarGupta7252/Outfit-web/commit/ef42e77) introduced both sides of the mismatch: generation required `garment_image_path`, while the two bulk upload flows created active preview-only templates.
- [`de38cc5` — “Hide templates without garment references” (2026-12-22)](https://github.com/SaurabhKumarGupta7252/Outfit-web/commit/de38cc5) did not create the missing data. It added catalog filtering and trimmed-path validation, making the existing inconsistency more explicit.

## Impact observed

A read-only audit of the database configured in the workspace found **5,178 active templates** before the backfill: **580 ready** and **4,598 with a preview but no garment reference**. None had a malformed HTTPS reference. This audit database is configured with `NODE_ENV=development`; its counts have not been independently confirmed against the Render production database.

## Resolution

- Both upload routes now register the uploaded private image for both preview and garment roles.
- Generation can read a private stored garment image as well as a legacy HTTPS garment path.
- Migration `0018_bulk_template_garment_references.sql` links existing preview assets to the garment role. It adds metadata rows referencing the same Cloudinary assets; it does not delete or re-upload images, categories, or templates.
- The public catalog excludes templates without a usable garment source, and admin API validation prevents activating a template without one.
- `npm run check:template-readiness` provides a repeatable, read-only audit by category.

The migration was applied to the workspace-configured database. The subsequent audit reported **5,178 ready, 0 missing, 0 invalid**. No categories or templates were deleted or re-uploaded.

## Verification and production follow-up

- `npm test`: 54 tests passed.
- Migration 0018 was dry-run in a transaction first; it reported 4,598 rows and was rolled back. The migration was later applied to the workspace-configured database.
- JavaScript syntax checks and `git diff --check` passed.
- PR [#33](https://github.com/SaurabhKumarGupta7252/Outfit-web/pull/33) contains the code and migration changes.

Before production rollout, confirm the production database target, deploy the API changes, run `npm run db:migrate` against that production database, then run `npm run check:template-readiness` there. No delete-and-reupload operation is required.
