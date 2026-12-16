const DISCONNECTED_CODE = 'EVOLUTION_SENDER_DISCONNECTED';
const DISCONNECTED_MESSAGE = 'La conexión directa está desconectada. Conéctala en Ajustes.';

async function stopDisconnectedJob(db, job) {
  await db.query(`WITH paused AS (
      UPDATE broadcast_campaigns
      SET status = 'interrupted', completed_at = COALESCE(completed_at, NOW())
      WHERE id = $1 AND organization_id = $2 AND sending_provider = 'evolution'
        AND status IN ('processing', 'interrupted')
      RETURNING id
    ), resolved AS (
      UPDATE broadcast_jobs j
      SET state = 'done', result = jsonb_build_object('success', FALSE, 'error', $4::text, 'errorCode', $5::text)
      FROM paused c
      WHERE j.id = $3 AND j.campaign_id = c.id AND j.organization_id = $2 AND j.state = 'processing'
      RETURNING j.campaign_id, j.organization_id, j.item
    )
    INSERT INTO broadcast_campaign_recipients
      (campaign_id, organization_id, destination_phone, original_phone, contact_name, result_status, error_code, error_message)
    SELECT campaign_id, organization_id, item->>'phone',
      COALESCE(item->>'originalPhone', item->>'phone'), item->>'contactName', 'failed', $5, $4
    FROM resolved`, [job.campaign_id, job.organization_id, job.id, DISCONNECTED_MESSAGE, DISCONNECTED_CODE]);
}

// The legacy response had only an error field. That exact response was
// returned before the application attempted to send the message to Evolution.
async function reconcileDisconnectedJobs(db, orgId) {
  await db.query(`WITH stopped AS (
      SELECT c.id FROM broadcast_campaigns c
      WHERE c.organization_id = $1 AND c.server_managed AND c.sending_provider = 'evolution'
        AND c.status = 'interrupted'
        AND EXISTS (
          SELECT 1 FROM broadcast_jobs j WHERE j.campaign_id = c.id
            AND j.organization_id = c.organization_id AND j.state = 'unknown'
            AND j.result = jsonb_build_object('error', $2::text)
        )
      ORDER BY c.id FOR UPDATE
    ), resolved AS (
      UPDATE broadcast_jobs j
      SET state = 'done', result = jsonb_build_object('success', FALSE, 'error', $2::text, 'errorCode', $3::text)
      FROM stopped c
      WHERE j.campaign_id = c.id AND j.organization_id = $1 AND j.state = 'unknown'
        AND j.result = jsonb_build_object('error', $2::text)
        AND NULLIF(j.item->>'phone', '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM broadcast_campaign_recipients r
          WHERE r.campaign_id = j.campaign_id AND r.organization_id = j.organization_id
            AND r.destination_phone = j.item->>'phone'
        )
      RETURNING j.campaign_id, j.organization_id, j.item
    )
    INSERT INTO broadcast_campaign_recipients
      (campaign_id, organization_id, destination_phone, original_phone, contact_name, result_status, error_code, error_message)
    SELECT campaign_id, organization_id, item->>'phone',
      COALESCE(item->>'originalPhone', item->>'phone'), item->>'contactName', 'failed', $3, $2
    FROM resolved`, [orgId, DISCONNECTED_MESSAGE, DISCONNECTED_CODE]);
}

module.exports = { DISCONNECTED_CODE, DISCONNECTED_MESSAGE, reconcileDisconnectedJobs, stopDisconnectedJob };
