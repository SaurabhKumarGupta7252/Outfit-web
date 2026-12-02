// Audit: find DB image records whose Cloudinary file no longer exists, then soft-delete them.
//
// Usage:
//   node scripts/audit-images.js          -- dry run (shows what would be deleted)
//   node scripts/audit-images.js --fix    -- actually marks them deleted_at = now()
//
// What it does:
//   1. Fetches every authenticated resource from Cloudinary (paginated)
//   2. Queries all active DB images (deleted_at IS NULL)
//   3. Any DB row whose public_id isn't on Cloudinary → orphaned
//   4. --fix: soft-deletes orphaned rows (same as app does for normal deletion)

import 'dotenv/config';
import { v2 as cloudinary } from 'cloudinary';
import { pool } from '../src/db/index.js';

const DRY_RUN = !process.argv.includes('--fix');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  secure: true,
});

async function fetchAllCloudinaryIds() {
  const folder = process.env.CLOUDINARY_FOLDER || 'outfit-api';
  const ids = new Set();
  let nextCursor;

  console.log(`Fetching Cloudinary resources under "${folder}"…`);
  do {
    const res = await cloudinary.api.resources({
      type: 'authenticated',
      resource_type: 'image',
      prefix: folder + '/',
      max_results: 500,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    });
    for (const r of res.resources) ids.add(r.public_id);
    nextCursor = res.next_cursor;
    process.stdout.write(`  fetched ${ids.size} so far…\r`);
  } while (nextCursor);

  console.log(`\nCloudinary: ${ids.size} authenticated images found.`);
  return ids;
}

async function run() {
  const cloudinaryIds = await fetchAllCloudinaryIds();

  const { rows: dbImages } = await pool.query(
    `SELECT id, public_id, kind, created_at FROM images WHERE deleted_at IS NULL ORDER BY created_at`,
  );
  console.log(`Database: ${dbImages.length} active image records (deleted_at IS NULL).`);

  const orphans = dbImages.filter((img) => !cloudinaryIds.has(img.public_id));

  if (!orphans.length) {
    console.log('\n✓ No orphaned records — DB and Cloudinary are in sync.');
    await pool.end();
    return;
  }

  console.log(`\nOrphaned records (in DB but not on Cloudinary): ${orphans.length}`);
  for (const img of orphans) {
    console.log(`  id=${img.id}  kind=${img.kind}  public_id=${img.public_id}  created=${new Date(img.created_at).toLocaleDateString()}`);
  }

  if (DRY_RUN) {
    console.log('\n[DRY RUN] No changes made. Re-run with --fix to soft-delete these records.');
  } else {
    const ids = orphans.map((img) => img.id);
    await pool.query(
      `UPDATE images SET deleted_at = now() WHERE id = ANY($1::int[])`,
      [ids],
    );
    console.log(`\n✓ Soft-deleted ${ids.length} orphaned records (deleted_at = now()).`);
    console.log('  Generations that referenced these images will show no output — this is correct.');
  }

  await pool.end();
}

run().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
