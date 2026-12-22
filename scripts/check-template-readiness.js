import { pool, query } from '../src/db/index.js';

try {
  const { rows: [summary] } = await query(`
    SELECT
      count(*) FILTER (WHERE is_active)::int AS active_templates,
      count(*) FILTER (WHERE is_active AND NULLIF(BTRIM(garment_image_path), '') IS NOT NULL)::int AS ready_templates,
      count(*) FILTER (WHERE is_active AND NULLIF(BTRIM(garment_image_path), '') IS NULL)::int AS missing_garment_reference,
      count(*) FILTER (WHERE is_active AND NULLIF(BTRIM(garment_image_path), '') IS NOT NULL
                        AND BTRIM(garment_image_path) NOT ILIKE 'https://%')::int AS invalid_garment_url
    FROM templates
  `);

  const { rows: categories } = await query(`
    SELECT COALESCE(c.name, '(no category)') AS category,
           count(*) FILTER (WHERE t.is_active)::int AS active_templates,
           count(*) FILTER (WHERE t.is_active AND NULLIF(BTRIM(t.garment_image_path), '') IS NULL)::int AS missing_garment_reference
      FROM templates t
      LEFT JOIN categories c ON c.id = t.category_id
     GROUP BY c.name
    HAVING count(*) FILTER (WHERE t.is_active AND NULLIF(BTRIM(t.garment_image_path), '') IS NULL) > 0
     ORDER BY missing_garment_reference DESC, category
  `);

  console.log(JSON.stringify({ summary, categoriesWithMissingReferences: categories }, null, 2));
  if (summary.missing_garment_reference || summary.invalid_garment_url) process.exitCode = 1;
} finally {
  await pool.end();
}
