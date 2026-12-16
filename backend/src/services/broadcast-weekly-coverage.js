async function weeklyBroadcastCoverage(pool, orgId, now = new Date()) {
  const { rows: [result] } = await pool.query(`
    WITH clock AS (
      SELECT $2::timestamptz AS as_of,
        date_trunc('week', $2::timestamptz AT TIME ZONE 'America/Santiago') AS local_monday
    ), week AS (
      SELECT as_of, local_monday, local_monday AT TIME ZONE 'America/Santiago' AS starts_at
      FROM clock
    ), source_phones AS (
      SELECT phone, 'contact' AS kind, contact_type = 'customer' AS is_customer, opt_out
      FROM contacts WHERE organization_id = $1
      UNION ALL
      SELECT COALESCE(NULLIF(r.destination_phone, ''), r.original_phone),
        CASE WHEN r.result_status = 'unknown' THEN 'uncertain' ELSE 'covered' END, FALSE, FALSE
      FROM broadcast_campaign_recipients r
      JOIN broadcast_campaigns c ON c.id = r.campaign_id AND c.organization_id = r.organization_id
      CROSS JOIN week w
      WHERE r.organization_id = $1 AND NOT c.test_mode AND r.created_at BETWEEN w.starts_at AND w.as_of
        AND (r.result_status = 'unknown' OR (
          r.result_status = 'accepted' AND r.provider_status IS DISTINCT FROM 'failed'
          AND NOT EXISTS (
            SELECT 1 FROM messages m WHERE m.whatsapp_message_id = r.whatsapp_message_id AND m.status = 'failed'
          )
        ))
      UNION ALL
      SELECT j.item->>'phone', CASE WHEN j.state = 'unknown' THEN 'uncertain' ELSE 'covered' END, FALSE, FALSE
      FROM broadcast_jobs j
      JOIN broadcast_campaigns c ON c.id = j.campaign_id AND c.organization_id = j.organization_id
      CROSS JOIN week w
      WHERE j.organization_id = $1 AND NOT c.test_mode
        AND ((c.status = 'processing' AND j.state IN ('pending', 'processing'))
          OR (j.state = 'unknown' AND j.claimed_at BETWEEN w.starts_at AND w.as_of))
      UNION ALL
      SELECT e.phone, 'covered', FALSE, FALSE
      FROM campaign_journey_enrollments e
      JOIN campaign_journeys j ON j.id = e.journey_id AND j.organization_id = e.organization_id
      WHERE e.organization_id = $1 AND e.status = 'active' AND j.status = 'active'
    ), digits AS (
      SELECT regexp_replace(split_part(split_part(trim(phone), '@', 1), ':', 1), '[^0-9]', '', 'g') AS number,
        kind, is_customer, opt_out
      FROM source_phones
      WHERE phone IS NOT NULL
    ), normalized AS (
      SELECT CASE WHEN number ~ '^9[0-9]{8}$' THEN '56' || number
                  WHEN number ~ '^00[1-9]' THEN substring(number FROM 3)
                  ELSE number END AS phone, kind, is_customer, opt_out
      FROM digits
    ), coverage AS (
      SELECT phone, bool_or(kind = 'contact') AS is_contact, bool_or(is_customer) AS is_customer,
        bool_or(opt_out) AS opt_out, bool_or(kind = 'covered') AS covered, bool_or(kind = 'uncertain') AS uncertain
      FROM normalized
      WHERE phone ~ '^[1-9][0-9]{7,14}$'
      GROUP BY phone
    )
    SELECT to_char(w.local_monday, 'YYYY-MM-DD') AS "weekStart",
      COUNT(*) FILTER (WHERE c.covered)::int AS covered,
      COUNT(*) FILTER (WHERE c.uncertain AND NOT c.covered)::int AS uncertain,
      COALESCE(jsonb_agg(jsonb_build_object('phone', c.phone,
        'type', CASE WHEN c.is_customer THEN 'customer' ELSE 'lead' END, 'optOut', c.opt_out) ORDER BY c.phone)
        FILTER (WHERE c.is_contact AND NOT c.covered AND NOT c.uncertain), '[]'::jsonb) AS contacts
    FROM week w LEFT JOIN coverage c ON c.is_contact
    GROUP BY w.local_monday`, [orgId, now]);
  return result;
}

async function weeklyCampaignLeadPhones(pool, orgId, now) {
  const { contacts } = await weeklyBroadcastCoverage(pool, orgId, now);
  return contacts.filter(contact => contact.type === 'lead' && !contact.optOut).map(contact => contact.phone);
}

module.exports = { weeklyBroadcastCoverage, weeklyCampaignLeadPhones };
