-- Bulk-uploaded files are garment photos and already have a private preview image row.
-- Reuse that Cloudinary asset as the generation reference for active and hidden templates;
-- do not upload bytes twice or prevent a hidden template from being reactivated later.
INSERT INTO "template_images" (template_id, category_id, public_id, format, bytes, mime_type, width, height, kind)
SELECT t.id, preview.category_id, preview.public_id, preview.format, preview.bytes,
       preview.mime_type, preview.width, preview.height, 'garment'
  FROM "templates" t
  JOIN LATERAL (
    SELECT ti.category_id, ti.public_id, ti.format, ti.bytes, ti.mime_type, ti.width, ti.height
      FROM "template_images" ti
     WHERE ti.template_id = t.id AND ti.kind = 'preview'
     ORDER BY ti.created_at, ti.id
     LIMIT 1
  ) preview ON true
 WHERE NULLIF(BTRIM(t.garment_image_path), '') IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM "template_images" existing
      WHERE existing.template_id = t.id AND existing.kind = 'garment'
   );
