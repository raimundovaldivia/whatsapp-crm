const { phoneVariants } = require('./order-product-catalog');

const columns = 'id, rut, legal_name, business_activity, address, city, email, is_default';
const fields = ['rut', 'legal_name', 'business_activity', 'address', 'city', 'email'];

function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function billingPhone(rawPhone) {
  const [phone] = phoneVariants(rawPhone);
  if (!phone) throw invalid('Selecciona un cliente con teléfono.');
  return phone;
}

async function isBusinessCustomer(client, orgId, phone) {
  const { rows: [contact] } = await client.query(
    `SELECT client_type FROM contacts
      WHERE organization_id = $1 AND phone = ANY($2::text[])
      ORDER BY (phone = $3) DESC, updated_at DESC NULLS LAST LIMIT 1`,
    [orgId, phoneVariants(phone), phone],
  );
  return contact?.client_type === 'empresa';
}

function businessOnly() {
  return invalid('La facturación está disponible solo para clientes empresa.', 403);
}

function billingData(input) {
  const data = Object.fromEntries(fields.map(field => [
    field, typeof input[field] === 'string' ? input[field].trim() : '',
  ]));
  if (fields.some(field => field !== 'email' && !data[field]) ||
      fields.some(field => data[field].length > 250)) {
    throw invalid('Completa el RUT, razón social, giro, dirección y comuna. Cada campo admite hasta 250 caracteres.');
  }
  const rut = data.rut.toUpperCase().replace(/[.\s-]/g, '');
  if (!/^\d{7,8}[\dK]$/.test(rut)) throw invalid('Ingresa un RUT válido.');
  const body = rut.slice(0, -1);
  const sum = [...body].reverse().reduce((total, digit, index) => total + Number(digit) * (2 + index % 6), 0);
  const digit = 11 - sum % 11;
  if (rut.at(-1) !== (digit === 11 ? '0' : digit === 10 ? 'K' : String(digit))) {
    throw invalid('El dígito verificador del RUT no coincide.');
  }
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    throw invalid('Ingresa un correo de facturación válido.');
  }
  data.rut = `${body}-${rut.at(-1)}`;
  return data;
}

async function listBillingProfiles(pool, orgId, rawPhone) {
  const phone = billingPhone(rawPhone);
  if (!await isBusinessCustomer(pool, orgId, phone)) return [];
  const { rows } = await pool.query(
    `SELECT ${columns} FROM contact_billing_profiles WHERE organization_id = $1 AND phone = $2
     ORDER BY is_default DESC, legal_name, id`,
    [orgId, phone],
  );
  return rows;
}

async function saveBillingProfile(pool, orgId, rawPhone, input, id = null) {
  const phone = billingPhone(rawPhone);
  const data = billingData(input);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!await isBusinessCustomer(client, orgId, phone)) throw businessOnly();
    await client.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [orgId, phone]);
    const { rows: [current] } = await client.query(
      'SELECT id FROM contact_billing_profiles WHERE organization_id = $1 AND phone = $2 AND is_default',
      [orgId, phone],
    );
    const isDefault = input.is_default === true || !current || current.id === id;
    if (isDefault && current && current.id !== id) {
      await client.query(
        'UPDATE contact_billing_profiles SET is_default = FALSE WHERE organization_id = $1 AND phone = $2 AND id = $3',
        [orgId, phone, current.id],
      );
    }
    const params = [orgId, phone, ...fields.map(field => data[field]), isDefault];
    const { rows: [saved] } = id == null
      ? await client.query(
        `INSERT INTO contact_billing_profiles
          (organization_id, phone, rut, legal_name, business_activity, address, city, email, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${columns}`, params,
      )
      : await client.query(
        `UPDATE contact_billing_profiles
            SET rut = $3, legal_name = $4, business_activity = $5, address = $6, city = $7, email = $8, is_default = $9
          WHERE organization_id = $1 AND phone = $2 AND id = $10 RETURNING ${columns}`, [...params, id],
      );
    if (!saved) throw invalid('Perfil de facturación no encontrado.', 404);
    await client.query('COMMIT');
    return saved;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function billingSnapshot(pool, orgId, rawPhone, profileId) {
  if (profileId == null) return null;
  if (!Number.isSafeInteger(profileId) || profileId < 1 || profileId > 2147483647) {
    throw invalid('Selecciona un perfil de facturación válido.');
  }
  const phone = billingPhone(rawPhone);
  const { rows: [profile] } = await pool.query(
    `SELECT id AS profile_id, ${fields.join(', ')} FROM contact_billing_profiles
      WHERE organization_id = $1 AND phone = $2 AND id = $3`,
    [orgId, phone, profileId],
  );
  if (!profile) throw invalid('El perfil de facturación seleccionado no pertenece a este cliente.', 404);
  if (!await isBusinessCustomer(pool, orgId, phone)) throw businessOnly();
  return profile;
}

module.exports = { listBillingProfiles, saveBillingProfile, billingSnapshot };
