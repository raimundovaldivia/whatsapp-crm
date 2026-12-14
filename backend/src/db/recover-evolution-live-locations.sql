-- Recover recent messages ignored before live locations were supported.
-- Claim the backfill and insert its results atomically, once per organization.
WITH claimed_orgs AS (
  INSERT INTO settings (organization_id, key, value)
  SELECT id, '__migration_recover_evolution_live_locations', 'done'
  FROM organizations
  ON CONFLICT (organization_id, key) DO NOTHING
  RETURNING organization_id
), events AS (
  SELECT w.organization_id, w.params->>'channelId' AS channel_id,
         event.data->'key' AS message_key, event.data->'message'->'liveLocationMessage' AS location,
         event.data->>'messageTimestamp' AS message_timestamp, w.created_at
  FROM claimed_orgs
  JOIN webhook_inbox w USING (organization_id)
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE jsonb_typeof(w.payload->'data')
      WHEN 'array' THEN w.payload->'data'
      ELSE jsonb_build_array(w.payload->'data')
    END
  ) AS event(data)
  WHERE w.provider = 'evolution' AND w.status = 'completed'
    AND w.created_at >= NOW() - INTERVAL '48 hours'
    AND lower(replace(w.payload->>'event', '_', '.')) = 'messages.upsert'
    AND event.data->'message' ? 'liveLocationMessage'
), points AS (
  SELECT organization_id, channel_id, message_key->>'id' AS message_id,
         COALESCE(substring(message_key->>'senderPn' FROM '^([0-9]{8,15})@s\.whatsapp\.net$'),
                  substring(message_key->>'remoteJidAlt' FROM '^([0-9]{8,15})@s\.whatsapp\.net$'),
                  substring(message_key->>'remoteJid' FROM '^([0-9]{8,15})@s\.whatsapp\.net$')) AS phone,
         CASE WHEN jsonb_typeof(location->'degreesLatitude') = 'number'
              THEN (location->>'degreesLatitude')::numeric END AS lat,
         CASE WHEN jsonb_typeof(location->'degreesLongitude') = 'number'
              THEN (location->>'degreesLongitude')::numeric END AS lng,
         CASE WHEN message_timestamp ~ '^[0-9]{10}$'
              THEN to_timestamp(message_timestamp::double precision) ELSE created_at END AS received_at
  FROM events
  WHERE message_key->>'fromMe' = 'false' AND message_key->>'id' <> ''
)
INSERT INTO messages (conversation_id, whatsapp_message_id, direction, content, type, sent_by, created_at)
SELECT c.id, p.message_id, 'inbound',
       '📍 Ubicación en tiempo real: https://www.google.com/maps/search/?api=1&query=' || trim_scale(p.lat) || ',' || trim_scale(p.lng),
       'location', 'client', p.received_at AT TIME ZONE 'UTC'
FROM points p
JOIN conversations c ON c.organization_id = p.organization_id
 AND c.whatsapp_channel_id::text = p.channel_id AND c.phone_number = p.phone
WHERE p.lat BETWEEN -90 AND 90 AND p.lng BETWEEN -180 AND 180
  AND p.received_at >= NOW() - INTERVAL '48 hours'
ON CONFLICT (whatsapp_message_id) DO NOTHING;
