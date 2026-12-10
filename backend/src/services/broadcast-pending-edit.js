const offerRules = require('./campaign-offers');

const httpError = (message, status = 409) => Object.assign(new Error(message), { status });

async function editableCampaign(client, orgId, campaignId, lock = false) {
  const { rows: [campaign] } = await client.query(`
    SELECT id, test_mode, server_managed, sending_provider, status, pacing_settings
    FROM broadcast_campaigns WHERE id = $1 AND organization_id = $2
    ${lock ? 'FOR UPDATE' : ''}`, [campaignId, orgId]);
  if (!campaign) throw httpError('Campaña no encontrada', 404);
  if (!campaign.server_managed || campaign.sending_provider !== 'evolution'
    || campaign.pacing_settings?.generationMode !== 'instruction') {
    throw httpError('La edición está disponible para campañas de redacción individual por Evolution.');
  }
  if (campaign.status !== 'interrupted') throw httpError('Detén el envío antes de editar los pendientes.');
  const { rows } = await client.query(`
    SELECT 1 FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2 AND state = 'processing' LIMIT 1
  `, [campaignId, orgId]);
  if (rows.length) throw httpError('Espera a que termine el mensaje que está en envío.');
  return campaign;
}

async function pendingMessages(pool, orgId, campaignId) {
  await editableCampaign(pool, orgId, campaignId);
  const { rows } = await pool.query(`
    SELECT id::text AS id, item->>'phone' AS phone, item->>'contactName' AS name,
           item->>'message' AS message, md5(item::text) AS version,
           COALESCE(item->'offers', CASE WHEN item ? 'offer' THEN jsonb_build_array(item->'offer') ELSE '[]'::jsonb END) AS offers
    FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2 AND state = 'pending'
    ORDER BY position`, [campaignId, orgId]);
  return rows;
}

async function savePendingMessages({ pool, orgId, campaignId, userId, edits, getProducts, getContact }) {
  const ids = new Set();
  if (!Array.isArray(edits) || !edits.length || edits.length > 5000 || edits.some(edit => {
    if (!edit || typeof edit.id !== 'string' || !/^[1-9]\d{0,18}$/.test(edit.id)
      || ids.has(edit.id) || typeof edit.version !== 'string' || !/^[a-f\d]{32}$/.test(edit.version)
      || (edit.offers !== undefined && (!Array.isArray(edit.offers) || edit.offers.length > 5
        || edit.offers.some(offer => !offer || typeof offer !== 'object' || Array.isArray(offer))))
      || typeof edit.message !== 'string' || !edit.message.trim() || edit.message.length > 4096) return true;
    ids.add(edit.id);
    return false;
  })) throw httpError('Revisa los mensajes pendientes. Cada texto debe tener entre 1 y 4096 caracteres.', 400);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const campaign = await editableCampaign(client, orgId, campaignId, true);
    const { rows } = await client.query(`SELECT id::text AS id, item, md5(item::text) AS version
      FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2
        AND state = 'pending' AND id::text = ANY($3::text[])`, [campaignId, orgId, [...ids]]);
    const previous = new Map(rows.map(row => [row.id, row]));
    if (edits.some(edit => previous.get(edit.id)?.version !== edit.version)) {
      throw httpError('Algún mensaje cambió desde que abriste la edición. Cierra y vuelve a abrir los pendientes.');
    }

    const changes = [];
    let catalog;
    for (const { id, message, offers } of edits) {
      const item = { ...previous.get(id).item, message: message.trim() };
      if (offers !== undefined) {
        if (campaign.pacing_settings?.purpose === 'repurchase' && offers.length) {
          throw httpError('Los recordatorios de recompra se guardan sin ofertas vinculadas.', 400);
        }
        if (offerRules.duplicateOfferProducts(offers)) throw httpError('Hay productos repetidos en una oferta.', 400);
        if (offers.length) {
          catalog ??= (await getProducts(orgId, true)).map(product => ({
            product_id: String(product.id), title: product.title, available: !product.deprecated_at,
            stock: product.stock, unit_cost: product.unit_cost, min_margin_pct: product.min_margin_pct,
            is_business: product.is_business === true,
          }));
          const contact = await getContact(orgId, campaign.test_mode ? item.originalPhone || item.phone : item.phone);
          const audience = offerRules.offerCatalogForAudience(catalog, contact?.client_type === 'empresa' ? 'empresa' : 'natural');
          for (const offer of offers) {
            const validation = offerRules.validateOfferDraft({ ...offer, recipients: [item.phone] }, { catalog: audience });
            if (!validation.ok) {
              const details = [...validation.missing.map(field => `falta ${field}`), ...validation.errors].join(', ');
              throw httpError(`Revisa la oferta de ${item.contactName || item.phone}. ${details}`, 400);
            }
          }
        }
        item.offers = offers.map(offer => ({
          product_id: String(offer.product_id), offer_price: Number(offer.offer_price),
          expires_at: offer.expires_at, scope: offer.scope, recipients: [item.phone],
          margin_confirmed: offer.margin_confirmed === true,
        }));
        delete item.offer;
        // These offers are linked when the worker sends this revised snapshot.
        item.campaignOfferIds = [];
      }
      changes.push({ id, item });
    }
    await client.query(`UPDATE broadcast_jobs j SET item = e.item
      FROM jsonb_to_recordset($3::jsonb) AS e(id text, item jsonb)
      WHERE j.campaign_id = $1 AND j.organization_id = $2 AND j.state = 'pending' AND j.id::text = e.id`,
    [campaignId, orgId, JSON.stringify(changes)]);
    await client.query(`UPDATE broadcast_campaigns SET pacing_settings = pacing_settings
      || jsonb_build_object('lastPendingEdit', jsonb_build_object('at', NOW(), 'userId', $3::integer, 'count', $4::integer))
      WHERE id = $1 AND organization_id = $2`, [campaignId, orgId, userId, changes.length]);
    await client.query('COMMIT');
    return changes.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function regeneratePendingMessages({ pool, orgId, campaignId, instruction, targets, generate }) {
  const ids = new Set();
  if (typeof instruction !== 'string' || instruction.trim().length < 10 || instruction.length > 6000
    || !Array.isArray(targets) || !targets.length || targets.length > 12 || targets.some(target => {
      if (!target || typeof target.id !== 'string' || !/^[1-9]\d{0,18}$/.test(target.id)
        || ids.has(target.id) || typeof target.version !== 'string' || !/^[a-f\d]{32}$/.test(target.version)
        || (target.offers !== undefined && !Array.isArray(target.offers))) return true;
      ids.add(target.id);
      return false;
    })) throw httpError('Revisa la instrucción y selecciona entre 1 y 12 borradores pendientes.', 400);

  const campaign = await editableCampaign(pool, orgId, campaignId);
  const { rows } = await pool.query(`SELECT id::text AS id, item, md5(item::text) AS version
    FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2
      AND state = 'pending' AND id::text = ANY($3::text[])`, [campaignId, orgId, [...ids]]);
  const jobs = new Map(rows.map(row => [row.id, row]));
  if (targets.some(target => jobs.get(target.id)?.version !== target.version)) {
    throw httpError('Algún borrador cambió. Cierra y vuelve a abrir los pendientes.');
  }

  const repurchase = campaign.pacing_settings?.purpose === 'repurchase';
  const groups = new Map();
  for (const target of targets) {
    const { item } = jobs.get(target.id);
    const offers = repurchase ? [] : (target.offers ?? offerRules.offerListFrom(item));
    const withoutOffers = !repurchase && target.offers?.length === 0;
    // Recipient lists belong to the old snapshots, so group by the offer terms.
    const terms = offers.map(offer => offer && ({
      product_id: offer.product_id, offer_price: offer.offer_price, expires_at: offer.expires_at,
      scope: offer.scope, margin_confirmed: offer.margin_confirmed,
    }));
    const key = JSON.stringify([terms, withoutOffers]);
    if (!groups.has(key)) groups.set(key, { terms, withoutOffers, recipients: [] });
    groups.get(key).recipients.push({ id: target.id, phone: campaign.test_mode ? item.originalPhone || item.phone : item.phone });
  }

  const byId = new Map();
  for (const { terms, withoutOffers, recipients } of groups.values()) {
    try {
      const { drafts } = await generate(orgId, {
        instruction: instruction.trim(),
        phones: recipients.map(({ phone }) => phone),
        ...(repurchase ? { contextSource: 'repurchase_ai' } : { campaignOffers: terms }),
      }, { withoutOffers });
      const byPhone = new Map(drafts.map(draft => [draft.phone, draft]));
      for (const { id, phone } of recipients) {
        const draft = byPhone.get(phone);
        if (draft?.decision !== 'draft') {
          byId.set(id, { id, decision: 'skip', reason: draft?.reason || 'La IA no devolvió un borrador válido.' });
          continue;
        }
        const generatedOffers = (draft.offers || []).map(offer => offer.fields);
        if ((withoutOffers && generatedOffers.length) || (terms.length && generatedOffers.length !== terms.length)) {
          byId.set(id, { id, decision: 'skip', reason: 'El borrador no incluye las ofertas configuradas para este cliente.' });
          continue;
        }
        byId.set(id, { id, decision: 'draft', message: draft.message,
          ...(terms.length || withoutOffers ? {} : { offers: generatedOffers }) });
      }
    } catch (error) {
      const reason = error.status && error.status < 500 ? error.message : 'No se pudo regenerar este borrador. Reintenta o edita el texto.';
      for (const { id } of recipients) byId.set(id, { id, decision: 'skip', reason });
    }
  }
  return targets.map(({ id }) => byId.get(id));
}

module.exports = { pendingMessages, savePendingMessages, regeneratePendingMessages };
