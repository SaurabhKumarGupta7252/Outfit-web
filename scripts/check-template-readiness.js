import { pool, query } from '../src/db/index.js';

try {
  const { rows: [summary] } = await query(`
    SELECT
      count(*) FILTER (WHERE is_active)::int AS active_templates,
      count(*) FILTER (WHERE is_active AND (
        COALESCE(BTRIM(garment_image_path) ILIKE 'https://%', false) OR EXISTS (
          SELECT 1 FROM template_images ti WHERE ti.template_id = templates.id AND ti.kind = 'garment'
        )
      ))::int AS ready_templates,
      count(*) FILTER (WHERE is_active AND NOT (COALESCE(BTRIM(garment_image_path) ILIKE 'https://%', false) OR EXISTS (
        SELECT 1 FROM template_images ti WHERE ti.template_id = templates.id AND ti.kind = 'garment'
      )))::int AS missing_garment_reference,
      count(*) FILTER (WHERE is_active AND NULLIF(BTRIM(garment_image_path), '') IS NOT NULL
                        AND BTRIM(garment_image_path) NOT ILIKE 'https://%'
                        AND NOT EXISTS (SELECT 1 FROM template_images ti WHERE ti.template_id = templates.id AND ti.kind = 'garment'))::int AS invalid_garment_url
    FROM templates
  `);

  const { rows: categories } = await query(`
    SELECT COALESCE(c.name, '(no category)') AS category,
           count(*) FILTER (WHERE t.is_active)::int AS active_templates,
           count(*) FILTER (WHERE t.is_active AND NOT (COALESCE(BTRIM(t.garment_image_path) ILIKE 'https://%', false) OR EXISTS (
             SELECT 1 FROM template_images ti WHERE ti.template_id = t.id AND ti.kind = 'garment'
           )))::int AS missing_garment_reference
      FROM templates t
      LEFT JOIN categories c ON c.id = t.category_id
     GROUP BY c.name
    HAVING count(*) FILTER (WHERE t.is_active AND NOT (COALESCE(BTRIM(t.garment_image_path) ILIKE 'https://%', false) OR EXISTS (
      SELECT 1 FROM template_images ti WHERE ti.template_id = t.id AND ti.kind = 'garment'
    ))) > 0
     ORDER BY missing_garment_reference DESC, category
  `);

  console.log(JSON.stringify({ summary, categoriesWithMissingReferences: categories }, null, 2));
  if (summary.missing_garment_reference || summary.invalid_garment_url) process.exitCode = 1;
} finally {
  await pool.end();
}
