const offerRules = require('./campaign-offers');

const httpError = (message, status = 409) => Object.assign(new Error(message), { status });

async function editableCampaign(client, orgId, campaignId, lock = false) {
  const { rows: [campaign] } = await client.query(`
    SELECT id, test_mode, server_managed, sending_provider, sending_channel_id, status, pacing_settings,
           template_name, scheduled_for, md5(pacing_settings::text) AS version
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
  return listPendingMessages(pool, orgId, campaignId);
}

async function listPendingMessages(pool, orgId, campaignId) {
  const { rows } = await pool.query(`
    SELECT id::text AS id, item->>'phone' AS phone, item->>'contactName' AS name,
           item->>'message' AS message, md5(item::text) AS version,
           COALESCE(item->'offers', CASE WHEN item ? 'offer' THEN jsonb_build_array(item->'offer') ELSE '[]'::jsonb END) AS offers
    FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2 AND state = 'pending'
    ORDER BY position`, [campaignId, orgId]);
  return rows;
}

// Mark omissions in the existing queue and campaign audit together.
async function excludeRecentCampaigns(pool, orgId, campaignId, detected = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const campaign = await editableCampaign(client, orgId, campaignId, true);
    const { rows } = await client.query(`
      WITH candidates AS (
        SELECT j.id, CASE WHEN $3::jsonb IS NULL
          THEN 'Ya recibió una campaña comercial hoy o ayer'
          ELSE $4::text END AS reason
        FROM broadcast_jobs j
        WHERE j.campaign_id = $1 AND j.organization_id = $2 AND j.state = 'pending'
          AND CASE WHEN $3::jsonb IS NULL THEN EXISTS (
            SELECT 1 FROM broadcast_campaign_recipients r
            JOIN broadcast_campaigns c ON c.id = r.campaign_id AND c.organization_id = r.organization_id
            LEFT JOIN whatsapp_channels wc ON wc.id = COALESCE((r.error_detail->>'channelId')::integer, c.sending_channel_id)
              AND wc.organization_id = r.organization_id
            WHERE r.organization_id = j.organization_id AND r.destination_phone = j.item->>'phone'
              AND r.result_status IN ('accepted', 'unknown') AND wc.assigned_user_id IS NULL
              AND COALESCE(r.template_name, '') !~* '^(cobro|cobranza|pedido_salio|pedido_en_camino|payment|delivery)'
              AND r.created_at >= ((DATE_TRUNC('day', NOW() AT TIME ZONE 'America/Santiago') - INTERVAL '1 day')
                AT TIME ZONE 'America/Santiago')
          ) ELSE EXISTS (
            SELECT 1 FROM jsonb_to_recordset($3::jsonb) AS hit(id text, version text)
            WHERE j.id::text = hit.id AND md5(j.item::text) = hit.version
          ) END
      ), omitted AS (
        UPDATE broadcast_jobs j SET state = 'done', result = jsonb_build_object(
          'phone', j.item->>'phone', 'success', false, 'skipped', true, 'error', candidates.reason)
        FROM candidates WHERE j.id = candidates.id AND j.state = 'pending'
        RETURNING j.id::text AS job_id, j.item, j.result
      ), audit AS (
        INSERT INTO broadcast_campaign_recipients
          (campaign_id, organization_id, destination_phone, original_phone, contact_name, result_status, error_message)
        SELECT $1, $2, item->>'phone', COALESCE(item->>'originalPhone', item->>'phone'),
          item->>'contactName', 'skipped', result->>'error' FROM omitted
      ) SELECT job_id FROM omitted`, [campaignId, orgId, detected === null ? null : JSON.stringify(detected),
      'Se omitió porque ya recibió una campaña comercial reciente']);
    if (detected !== null && rows.length !== detected.length) {
      throw httpError('Cambió la cola. Cierra y vuelve a abrir los pendientes.');
    }
    const messages = detected === null ? await listPendingMessages(client, orgId, campaignId) : undefined;
    await client.query('COMMIT');
    return detected === null ? { messages, excluded: rows.length, campaign: {
      channelId: campaign.sending_channel_id, name: campaign.template_name, scheduledFor: campaign.scheduled_for,
      pacing: campaign.pacing_settings, version: campaign.version,
    } } : rows.map(row => row.job_id);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

function validateCampaignChanges(settings, validatePacing) {
  if (settings === undefined) return { pacing: {} };
  const { version, channelId, name, scheduledFor, pacing: timings, manualReplies, includeActiveOrders, instruction } = settings || {};
  if (!/^[a-f\d]{32}$/.test(version || '')
    || (channelId !== undefined && (!Number.isInteger(channelId) || channelId < 1 || channelId > 2147483647))
    || (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200))
    || (manualReplies !== undefined && typeof manualReplies !== 'boolean')
    || (includeActiveOrders !== undefined && typeof includeActiveOrders !== 'boolean')
    || (instruction !== undefined && (typeof instruction !== 'string' || instruction.trim().length < 10 || instruction.length > 6000))) {
    throw httpError('Revisa los datos de la campaña.', 400);
  }
  if (scheduledFor !== undefined && scheduledFor !== null) {
    const time = typeof scheduledFor === 'string' && /Z$/.test(scheduledFor) ? Date.parse(scheduledFor) : NaN;
    if (!Number.isFinite(time) || time < Date.now() - 60000 || time > Date.now() + 30 * 86400000) {
      throw httpError('La fecha programada debe estar dentro de los próximos 30 días.', 400);
    }
  }
  if (timings !== undefined && !['intervalSeconds', 'batchSize', 'batchPauseSeconds'].every(key => Number.isInteger(timings?.[key]))) {
    throw httpError('Ingresa los tiempos y el tamaño del lote como números enteros.', 400);
  }
  const pacing = timings === undefined ? {} : validatePacing(timings);
  if (manualReplies !== undefined) pacing.manualReplies = manualReplies;
  if (includeActiveOrders !== undefined) pacing.includeActiveOrders = includeActiveOrders;
  if (instruction !== undefined) pacing.instruction = instruction.trim();
  return { version, channelId, name: name?.trim(), scheduledFor, pacing };
}

async function savePendingMessages({ pool, orgId, campaignId, userId, edits, settings, getProducts, getContact,
  resolveSender, validatePacing }) {
  const config = validateCampaignChanges(settings, validatePacing);
  const ids = new Set();
  if (!Array.isArray(edits) || (!edits.length && settings === undefined) || edits.length > 5000 || edits.some(edit => {
    if (!edit || typeof edit.id !== 'string' || !/^[1-9]\d{0,18}$/.test(edit.id)
      || ids.has(edit.id) || typeof edit.version !== 'string' || !/^[a-f\d]{32}$/.test(edit.version)
      || (edit.exclude !== undefined && edit.exclude !== true)
      || (edit.exclude ? edit.message !== undefined || edit.offers !== undefined
        : typeof edit.message !== 'string' || !edit.message.trim() || edit.message.length > 4096
          || (edit.offers !== undefined && (!Array.isArray(edit.offers) || edit.offers.length > 5
            || edit.offers.some(offer => !offer || typeof offer !== 'object' || Array.isArray(offer)))))) return true;
    ids.add(edit.id);
    return false;
  })) throw httpError('Revisa los mensajes pendientes. Cada texto debe tener entre 1 y 4096 caracteres.', 400);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const campaign = await editableCampaign(client, orgId, campaignId, true);
    if (settings !== undefined && config.version !== campaign.version) {
      throw httpError('La campaña cambió en otra ventana. Cierra y vuelve a abrir la edición.');
    }
    const switchingSender = config.channelId !== undefined && config.channelId !== campaign.sending_channel_id;
    if (switchingSender) {
      const { rows: [state] } = await client.query(`SELECT
        COUNT(*) FILTER (WHERE state = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE state = 'unknown')::int AS unknown
        FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2`, [campaignId, orgId]);
      if (state.unknown) throw httpError('Revisa los envíos sin confirmar antes de cambiar el remitente.');
      if (!state.pending || state.pending === edits.filter(edit => edit.exclude).length) {
        throw httpError('Debe quedar al menos un destinatario pendiente para cambiar el remitente.');
      }
      await resolveSender(orgId, 'evolution', config.channelId);
    }
    const { rows } = await client.query(`SELECT id::text AS id, item, md5(item::text) AS version
      FROM broadcast_jobs WHERE campaign_id = $1 AND organization_id = $2
        AND state = 'pending' AND id::text = ANY($3::text[])`, [campaignId, orgId, [...ids]]);
    const previous = new Map(rows.map(row => [row.id, row]));
    if (edits.some(edit => previous.get(edit.id)?.version !== edit.version)) {
      throw httpError('Algún mensaje cambió desde que abriste la edición. Cierra y vuelve a abrir los pendientes.');
    }

    const changes = [];
    const excluded = [];
    let catalog;
    for (const { id, message, offers, exclude } of edits) {
      if (exclude) {
        excluded.push(id);
        continue;
      }
      const item = { ...previous.get(id).item, message: message.trim() };
      if (offers !== undefined) {
        if (campaign.pacing_settings?.purpose === 'repurchase' && offers.length) {
          throw httpError('Los recordatorios de recompra se guardan sin ofertas vinculadas.', 400);
        }
        if (offerRules.hasOfferConflicts(offers)) {
          throw httpError('Usa nombres distintos para los combos y evita repetir productos con oferta individual.', 400);
        }
        if (offers.length) {
          catalog ??= (await getProducts(orgId, true)).map(product => ({
            product_id: String(product.id), title: product.title, available: !product.deprecated_at,
            stock: product.stock, price: product.price, unit_cost: product.unit_cost, min_margin_pct: product.min_margin_pct,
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
          product_id: String(offer.product_id ?? ''), offer_price: Number(offer.offer_price ?? 0),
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
    if (excluded.length) {
      await client.query(`WITH omitted AS (
        UPDATE broadcast_jobs SET state = 'done', result = jsonb_build_object(
          'phone', item->>'phone', 'success', false, 'skipped', true, 'error', 'Retirado al editar la campaña')
        WHERE campaign_id = $1 AND organization_id = $2 AND state = 'pending' AND id::text = ANY($3::text[])
        RETURNING item, result
      )
      INSERT INTO broadcast_campaign_recipients
        (campaign_id, organization_id, destination_phone, original_phone, contact_name, result_status, error_message)
      SELECT $1, $2, item->>'phone', COALESCE(item->>'originalPhone', item->>'phone'),
        item->>'contactName', 'skipped', result->>'error' FROM omitted`, [campaignId, orgId, excluded]);
    }
    if (switchingSender) {
      const { rows: pending } = await client.query(`SELECT item FROM broadcast_jobs
        WHERE campaign_id = $1 AND organization_id = $2 AND state = 'pending' AND item ? 'campaignOfferIds'`,
      [campaignId, orgId]);
      if (pending.some(({ item }) => item.campaignOfferIds?.length && !offerRules.offerListFrom(item).length)) {
        throw httpError('Hay ofertas antiguas sin datos para vincularlas al nuevo remitente. Actualízalas antes de cambiar de línea.');
      }
      // Accepted sends keep the original channel for history and recovery.
      if (campaign.sending_channel_id != null) {
        await client.query(`UPDATE broadcast_campaign_recipients
          SET error_detail = COALESCE(error_detail, '{}'::jsonb) || jsonb_build_object('channelId', $3::integer)
          WHERE campaign_id = $1 AND organization_id = $2 AND result_status = 'accepted'
            AND error_detail->>'channelId' IS NULL`, [campaignId, orgId, campaign.sending_channel_id]);
      }
      // Recreate only unsent offers in the conversation for the new channel.
      await client.query(`UPDATE broadcast_jobs SET item = item - 'campaignOfferIds'
        WHERE campaign_id = $1 AND organization_id = $2 AND state = 'pending' AND item ? 'campaignOfferIds'`, [campaignId, orgId]);
    }
    await client.query(`UPDATE broadcast_campaigns
      SET pacing_settings = pacing_settings || $5::jsonb
          || jsonb_build_object('lastPendingEdit', jsonb_build_object('at', NOW(), 'userId', $3::integer, 'count', $4::integer)),
        sending_channel_id = COALESCE($6::integer, sending_channel_id),
        template_name = COALESCE($7::text, template_name),
        scheduled_for = CASE WHEN $8::boolean THEN $9::timestamptz ELSE scheduled_for END
      WHERE id = $1 AND organization_id = $2`, [campaignId, orgId, userId, changes.length + excluded.length,
      JSON.stringify(config.pacing), config.channelId ?? null, config.name ?? null,
      config.scheduledFor !== undefined, config.scheduledFor ?? null]);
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
          byId.set(id, { id, decision: 'skip', reason: draft?.reason || 'La IA no devolvió un borrador válido.', reasonCode: draft?.reasonCode });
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
  const recent = targets.filter(({ id }) => byId.get(id)?.reasonCode === 'recent_campaign');
  if (recent.length) {
    const excluded = await excludeRecentCampaigns(pool, orgId, campaignId, recent.map(({ id, version }) => ({ id, version })));
    for (const id of excluded) byId.set(id, { id, decision: 'excluded', reason: byId.get(id).reason });
  }
  return targets.map(({ id }) => {
    const { reasonCode, ...draft } = byId.get(id);
    return draft;
  });
}


const EXPIRED_OFFER = 'La oferta venció antes del envío; mensaje omitido';

async function updateExpiredCampaign({ pool, orgId, campaignId, userId, message }) {
  if (typeof message !== 'string' || !message.trim() || message.length > 4096) {
    throw httpError('Escribe un mensaje actualizado de hasta 4096 caracteres.', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await editableCampaign(client, orgId, campaignId, true);
    const { rows: [counts] } = await client.query(`
      WITH eligible AS (
        SELECT j.id, j.state, j.item->>'phone' AS phone
        FROM broadcast_jobs j
        WHERE j.organization_id = $1 AND j.campaign_id = $2
          AND (j.state = 'pending' OR (
            j.state = 'done' AND j.result->>'skipped' = 'true' AND j.result->>'error' = $3
            AND EXISTS (SELECT 1 FROM broadcast_campaign_recipients r
              WHERE r.organization_id = $1 AND r.campaign_id = $2
                AND r.destination_phone = j.item->>'phone' AND r.whatsapp_message_id IS NULL
                AND r.result_status = 'skipped' AND r.error_message = $3)
          ))
      ), safe AS (
        SELECT DISTINCT ON (e.phone) e.*
        FROM eligible e
        WHERE NOT EXISTS (SELECT 1 FROM broadcast_campaign_recipients r
          WHERE r.organization_id = $1 AND r.campaign_id = $2
            AND r.destination_phone = e.phone
            AND (r.whatsapp_message_id IS NOT NULL OR r.result_status IN ('accepted', 'unknown')))
          AND NOT EXISTS (SELECT 1 FROM broadcast_jobs j
            WHERE j.organization_id = $1 AND j.campaign_id = $2 AND j.item->>'phone' = e.phone
              AND (j.state = 'unknown' OR j.result->>'success' = 'true'))
        ORDER BY e.phone, (e.state = 'pending') DESC, e.id
      ), blocked AS (
        UPDATE broadcast_jobs j SET state = 'done', result = jsonb_build_object(
          'phone', e.phone, 'success', false, 'skipped', true, 'error', 'Envío previo o destinatario duplicado')
        FROM eligible e WHERE j.id = e.id AND e.state = 'pending'
          AND NOT EXISTS (SELECT 1 FROM safe WHERE safe.id = e.id)
      ), revised AS (
        UPDATE broadcast_jobs j SET state = 'pending', claimed_at = NULL, result = NULL,
          item = (j.item - 'offer' - 'offers' - 'campaignOfferIds')
            || jsonb_build_object('message', $4::text)
            || CASE WHEN s.state = 'done' THEN jsonb_build_object('previousOmission', j.result) ELSE '{}'::jsonb END
        FROM safe s WHERE j.id = s.id RETURNING s.phone, s.state AS previous_state
      ), clear_old_omissions AS (
        DELETE FROM broadcast_campaign_recipients r USING revised
        WHERE revised.previous_state = 'done' AND r.organization_id = $1 AND r.campaign_id = $2
          AND r.destination_phone = revised.phone AND r.whatsapp_message_id IS NULL
          AND r.result_status = 'skipped' AND r.error_message = $3
      )
      SELECT COUNT(*) FILTER (WHERE previous_state = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE previous_state = 'done')::int AS recovered FROM revised`,
    [orgId, campaignId, EXPIRED_OFFER, message.trim()]);
    if (counts.pending + counts.recovered === 0) throw httpError('No hay destinatarios elegibles para actualizar.');
    await client.query(`UPDATE broadcast_campaigns
      SET pacing_settings = pacing_settings || jsonb_build_object('excludeOrdersThisWeek', true,
        'lastPendingEdit', jsonb_build_object('at', NOW(), 'userId', $3::integer, 'count', $4::integer))
      WHERE organization_id = $1 AND id = $2`, [orgId, campaignId, userId, counts.pending + counts.recovered]);
    await client.query('COMMIT');
    return counts;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { pendingMessages, savePendingMessages, regeneratePendingMessages, excludeRecentCampaigns, updateExpiredCampaign };
