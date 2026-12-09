BEGIN;
SELECT pg_advisory_xact_lock(641309122026);

-- Reemplaza únicamente cajas retail activas de 100 huevos. Los productos
-- originales se conservan deprecados para que pedidos históricos y vigentes
-- sigan mostrando exactamente el formato y precio acordados.
DO $$
DECLARE
  org_id INTEGER;
  old_box RECORD;
  new_box_id INTEGER;
  box_size TEXT;
  new_title TEXT;
  new_sku TEXT;
BEGIN
  SELECT id INTO org_id FROM organizations WHERE slug = 'diez-rios-mrs96z69';
  IF org_id IS NULL THEN RETURN; END IF;

  FOR old_box IN
    SELECT p.*
      FROM products p
     WHERE p.organization_id = org_id
       AND p.active = TRUE
       AND p.deprecated_at IS NULL
       AND COALESCE(p.is_business, FALSE) = FALSE
       AND COALESCE(p.title, '') ~* 'caja'
       AND (
         p.pack_units = 100
         OR COALESCE(p.title, '') ~* '(^|[^[:digit:]])100([^[:digit:]]|$)'
       )
       AND (
         COALESCE(p.egg_size, '') ~* '^(XL|Jumbo)$'
         OR COALESCE(p.title, '') ~* '(^|[^[:alnum:]])XL([^[:alnum:]]|$)'
         OR COALESCE(p.title, '') ~* 'Jumbo'
       )
     ORDER BY p.id
  LOOP
    box_size := CASE
      WHEN COALESCE(old_box.egg_size, old_box.title, '') ~* 'Jumbo' THEN 'Jumbo'
      ELSE 'XL'
    END;
    new_title := 'Huevos ' || box_size || ' · Caja de 120';
    new_sku := 'DR-EGG-BOX-' || upper(box_size) || '-120';

    INSERT INTO product_catalog_archive(product_id, organization_id, snapshot)
    VALUES(old_box.id, org_id, to_jsonb(old_box))
    ON CONFLICT (product_id) DO NOTHING;

    SELECT p.id INTO new_box_id
      FROM products p
     WHERE p.organization_id = org_id
       AND p.active = TRUE
       AND p.deprecated_at IS NULL
       AND COALESCE(p.is_business, FALSE) = FALSE
       AND COALESCE(p.title, '') ~* 'caja'
       AND (p.pack_units = 120 OR COALESCE(p.title, '') ~* '(^|[^[:digit:]])120([^[:digit:]]|$)')
       AND (
         (box_size = 'Jumbo' AND COALESCE(p.egg_size, p.title, '') ~* 'Jumbo')
         OR (box_size = 'XL' AND COALESCE(p.egg_size, p.title, '') ~* '(^|[^[:alnum:]])XL([^[:alnum:]]|$)')
       )
     ORDER BY p.id
     LIMIT 1;

    IF new_box_id IS NULL THEN
      INSERT INTO products (
        organization_id, title, description, price, compare_price, sku, stock,
        image_url, active, position, category, is_business, bulk_price,
        bulk_min_qty, unit_cost, min_margin_pct, egg_size, egg_color,
        pack_units, catalog_version
      ) VALUES (
        org_id,
        new_title,
        'Caja de 120 huevos de campo tamaño ' || box_size ||
          '. ' ||
          'El color de la cáscara se prepara según disponibilidad.',
        round(old_box.price * 1.2),
        CASE WHEN old_box.compare_price IS NULL THEN NULL ELSE round(old_box.compare_price * 1.2) END,
        new_sku,
        CASE WHEN old_box.stock < 0 THEN old_box.stock ELSE floor(old_box.stock * 100.0 / 120.0)::integer END,
        old_box.image_url,
        TRUE,
        old_box.position,
        old_box.category,
        FALSE,
        CASE WHEN old_box.bulk_price IS NULL THEN NULL ELSE round(old_box.bulk_price * 1.2) END,
        old_box.bulk_min_qty,
        CASE WHEN old_box.unit_cost IS NULL THEN NULL ELSE round(old_box.unit_cost * 1.2) END,
        old_box.min_margin_pct,
        box_size,
        old_box.egg_color,
        120,
        'eggs-v3-boxes-120'
      )
      RETURNING id INTO new_box_id;
    END IF;

    -- Un precio especial representa una caja completa. Escalarlo 20% conserva
    -- exactamente el precio personalizado por huevo para el formato de 120.
    INSERT INTO contact_price_overrides (
      organization_id, phone, product_id, product_title, custom_price
    )
    SELECT c.organization_id, c.phone, new_box_id::text, new_title,
           round(c.custom_price * 1.2)
      FROM contact_price_overrides c
     WHERE c.organization_id = org_id
       AND (c.product_id = old_box.id::text OR c.product_title = old_box.title)
    ON CONFLICT (organization_id, phone, product_id) DO NOTHING;

    -- Las ofertas personales todavía no canjeadas conservan su precio por
    -- huevo: cambian al producto de 120 y su precio sube exactamente 20%.
    -- Ofertas ya canjeadas no se tocan porque pertenecen a un pedido vigente
    -- o histórico de 100 huevos que debe mantenerse tal como se confirmó.
    UPDATE campaign_offers
       SET product_id = new_box_id::text,
           offer_price = round(offer_price * 1.2)
     WHERE organization_id = org_id
       AND product_id = old_box.id::text
       AND status = 'sent';

    UPDATE products
       SET active = FALSE,
           deprecated_at = COALESCE(deprecated_at, NOW()),
           replacement_product_id = new_box_id,
           updated_at = NOW()
     WHERE id = old_box.id AND organization_id = org_id;

    new_box_id := NULL;
  END LOOP;

  INSERT INTO settings(organization_id, key, value)
  VALUES(org_id, 'egg_boxes_120_applied', 'true')
  ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value;
END $$;

COMMIT;
