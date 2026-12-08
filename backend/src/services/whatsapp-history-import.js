const db = require('../db/database');

const maxMessages = 1000;
const maxAttachment = 4 * 1024 * 1024;
const maxTotalBytes = 6 * 1024 * 1024;
const mediaTypes = new Map([
  ['image/jpeg', 'image'], ['image/png', 'image'], ['image/webp', 'image'],
  ['audio/ogg', 'audio'], ['audio/mpeg', 'audio'], ['audio/mp4', 'audio'],
]);
const labels = { image: '📷 Imagen de WhatsApp', audio: '🎤 Audio de WhatsApp' };

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function matchesMediaType(buffer, mime) {
  const ascii = (start, end) => buffer.toString('ascii', start, end);
  switch (mime) {
    case 'image/jpeg': return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/png': return buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/webp': return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
    case 'audio/ogg': return ascii(0, 4) === 'OggS';
    case 'audio/mpeg': return ascii(0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
    case 'audio/mp4': return ascii(4, 8) === 'ftyp';
    default: return false;
  }
}

function normalizeHistory(input) {
  const { sourcePhone, messages } = input || {};
  if (typeof sourcePhone !== 'string' || !/^\+?[\d ()-]+$/.test(sourcePhone) ||
      !Array.isArray(messages) || !messages.length || messages.length > maxMessages) {
    throw badRequest('El archivo debe identificar la línea de origen y contener entre 1 y 1.000 mensajes.');
  }
  const phone = db.normalizePhone(sourcePhone);
  if (!/^[1-9]\d{7,14}$/.test(phone)) throw badRequest('El número de la línea de origen no es válido.');
  const ids = new Set();
  let bytes = 0;
  const rows = messages.map((entry, index) => {
    const invalid = message => badRequest('Mensaje ' + (index + 1) + ': ' + message);
    const { id, customerPhone, date, direction, type, content, attachment } = entry || {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(id) || ids.has(id)) {
      throw invalid('el identificador original falta, está repetido o tiene un formato inválido.');
    }
    ids.add(id);
    const customer = typeof customerPhone === 'string' && /^\+?[\d ()-]+$/.test(customerPhone)
      ? db.normalizePhone(customerPhone) : '';
    if (!/^[1-9]\d{7,14}$/.test(customer) || customer === phone) throw invalid('el teléfono del contacto no es válido.');
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(date)) {
      throw invalid('la fecha debe incluir hora y zona horaria.');
    }
    const createdAt = new Date(date);
    if (!Number.isFinite(createdAt.getTime()) || createdAt.getTime() > Date.now()) throw invalid('la fecha no es válida.');
    if (!['inbound', 'outbound'].includes(direction) || !['text', 'image', 'audio'].includes(type) ||
        typeof content !== 'string' || content.length > 12000 || (type === 'text' && !content.trim())) {
      throw invalid('el remitente, el tipo o el contenido no es válido.');
    }
    let media = null;
    if (attachment != null) {
      const { mime, base64 } = attachment;
      if (mediaTypes.get(mime) !== type || typeof base64 !== 'string' ||
          base64.length > Math.ceil(maxAttachment / 3) * 4 || base64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw invalid('el archivo adjunto no es válido.');
      const data = Buffer.from(base64, 'base64');
      if (data.length > maxAttachment || !matchesMediaType(data, mime)) throw invalid('el archivo no coincide con su tipo.');
      bytes += data.length;
      if (bytes > maxTotalBytes) throw badRequest('El lote supera los 6 MB de adjuntos. Divide el historial en archivos más pequeños.');
      media = { mime, data };
    }
    return { id, phone: customer, createdAt, direction, type, content, media };
  }).sort((a, b) => a.createdAt - b.createdAt);
  return { phone, rows };
}

async function listChannels(client, orgId) {
  const { rows } = await client.query(
    'SELECT id, name, phone_number FROM whatsapp_channels WHERE organization_id=$1 AND provider=$2 AND assigned_user_id IS NOT NULL AND phone_number IS NOT NULL ORDER BY name, id',
    [orgId, 'evolution']
  );
  return rows;
}

async function resolveChannel(client, orgId, channelId, source, lock) {
  const query = 'SELECT id, phone_number FROM whatsapp_channels WHERE organization_id=$1 AND id=$2 AND provider=$3 AND assigned_user_id IS NOT NULL';
  const { rows: [channel] } = await client.query(lock ? query + ' FOR UPDATE' : query, [orgId, channelId, 'evolution']);
  if (!channel) throw badRequest('No se encontró ese canal de despacho.', 404);
  if (db.normalizePhone(channel.phone_number) !== source) throw badRequest('El archivo corresponde a otra línea de WhatsApp.');
  return channel;
}

async function readExisting(client, orgId, messages) {
  const { rows } = await client.query(
    'SELECT m.id, m.whatsapp_message_id, m.media_id, m.type, m.direction, c.phone_number, c.whatsapp_channel_id ' +
    'FROM messages m JOIN conversations c ON c.id=m.conversation_id ' +
    'WHERE c.organization_id=$1 AND m.whatsapp_message_id=ANY($2::text[])',
    [orgId, messages.map(message => message.id)]
  );
  return new Map(rows.map(row => [row.whatsapp_message_id, row]));
}

function categorize(messages, existing, channelId) {
  const stats = { received: messages.length, conversations: new Set(messages.map(row => row.phone)).size,
    newMessages: 0, existingMessages: 0, conflicts: 0, availableAttachments: 0, missingAttachments: 0 };
  for (const row of messages) {
    const saved = existing.get(row.id);
    if (saved && (String(saved.whatsapp_channel_id) !== String(channelId) ||
        saved.phone_number !== row.phone || saved.type !== row.type || saved.direction !== row.direction)) {
      stats.conflicts++;
      continue;
    }
    if (saved) stats.existingMessages++;
    else stats.newMessages++;
    if (row.media && !saved?.media_id) stats.availableAttachments++;
    if (!row.media && !saved?.media_id && row.type !== 'text') stats.missingAttachments++;
  }
  return stats;
}

async function importHistory(pool, orgId, channelId, history, apply) {
  const client = await pool.connect();
  try {
    if (apply) await client.query('BEGIN');
    const channel = await resolveChannel(client, orgId, channelId, history.phone, apply);
    const existing = await readExisting(client, orgId, history.rows);
    const summary = categorize(history.rows, existing, channel.id);
    if (!apply) return summary;
    let imported = 0;
    let attachments = 0;
    const touched = new Set();
    for (const row of history.rows) {
      const saved = existing.get(row.id);
      const mediaRef = row.media ? 'resel-history:' + channel.id + ':' + row.id : null;
      if (saved) {
        if (!row.media || saved.media_id || String(saved.whatsapp_channel_id) !== String(channel.id) ||
            saved.phone_number !== row.phone || saved.type !== row.type || saved.direction !== row.direction) continue;
        const result = await client.query(
          'UPDATE messages SET media_id=$1, content=CASE WHEN content=$3 THEN $4 ELSE content END WHERE id=$2 AND media_id IS NULL RETURNING id',
          [mediaRef, saved.id, labels[row.type] + ' (archivo no disponible)', row.content || labels[row.type]]
        );
        if (!result.rowCount) continue;
        await saveMedia(client, orgId, saved.id, row.media);
        attachments++;
        continue;
      }
      await client.query('SAVEPOINT history_message');
      const { rows: [conversation] } = await client.query(
        'INSERT INTO conversations (organization_id, whatsapp_channel_id, phone_number, contact_name, agent_mode, agent_mode_changed_at, last_message_at, created_at) ' +
        "VALUES ($1,$2,$3,COALESCE((SELECT NULLIF(BTRIM(name),'') FROM contacts WHERE organization_id=$1 AND phone=$3),$3),'human',NOW(),NULL,$4) " +
        'ON CONFLICT (organization_id, (COALESCE(whatsapp_channel_id, 0)), phone_number) DO UPDATE SET phone_number=EXCLUDED.phone_number RETURNING id',
        [orgId, channel.id, row.phone, row.createdAt]
      );
      const content = row.content || labels[row.type] + (row.media ? '' : ' (archivo no disponible)');
      const { rows: [inserted] } = await client.query(
        'INSERT INTO messages (conversation_id, whatsapp_message_id, direction, content, type, status, sent_by, media_id, created_at) ' +
        "VALUES ($1,$2,$3,$4,$5,'sent',$6,$7,$8) ON CONFLICT (whatsapp_message_id) DO NOTHING RETURNING id",
        [conversation.id, row.id, row.direction, content, row.type, row.direction === 'outbound' ? 'human' : 'client', mediaRef, row.createdAt]
      );
      if (!inserted) {
        await client.query('ROLLBACK TO SAVEPOINT history_message');
        await client.query('RELEASE SAVEPOINT history_message');
        summary.conflicts++;
        continue;
      }
      await client.query('RELEASE SAVEPOINT history_message');
      if (row.media) {
        await saveMedia(client, orgId, inserted.id, row.media);
        attachments++;
      }
      await client.query(
        'UPDATE conversations SET last_message=$1,last_message_at=$2,updated_at=NOW() ' +
        'WHERE id=$3 AND organization_id=$4 AND (last_message_at IS NULL OR last_message_at <= $2)',
        [content, row.createdAt, conversation.id, orgId]
      );
      touched.add(conversation.id);
      imported++;
    }
    await client.query('COMMIT');
    return { ...summary, imported, attachments, updatedConversations: touched.size };
  } catch (error) {
    if (apply) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function saveMedia(client, orgId, messageId, media) {
  await client.query('INSERT INTO message_media_blobs (message_id, organization_id, content_type, data) VALUES ($1,$2,$3,$4)',
    [messageId, orgId, media.mime, media.data]);
}

module.exports = { normalizeHistory, listChannels, importHistory };
