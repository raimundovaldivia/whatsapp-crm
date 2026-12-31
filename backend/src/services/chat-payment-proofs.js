const { installmentTotal, recordInstallmentInTransaction, transferAmount } = require('./order-installments');
const { recordPaymentHistory } = require('./order-payment-history');
const { randomUUID } = require('node:crypto');
const { normalizePhone } = require('./customer-identity');

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

const linkedIds = proof => proof.order_ids || (proof.order_id == null ? [] : [proof.order_id]);
const sameIds = (first, second) => first.length === second.length && first.every(id => second.includes(id));

const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;
const phone = value => normalizePhone(String(value || '').split(/[@:]/)[0]);
const canLink = proof => ['pending', 'pre_verified'].includes(proof.status)
  && !proof.bank_movement_id && Number(proof.credit_amount) === 0;
const creditForProof = "COALESCE((SELECT amount FROM payment_account_credits c " +
  "WHERE c.organization_id=p.organization_id AND c.proof_id=p.id), 0) AS credit_amount";

async function getImage(client, orgId, messageId) {
  const { rows: [image] } = await client.query(
    "SELECT m.media_id, m.conversation_id, c.phone_number, c.contact_name FROM messages m " +
    "JOIN conversations c ON c.id=m.conversation_id AND c.organization_id=$1 " +
    "WHERE m.id=$2 AND m.direction='inbound' AND m.type='image' AND NULLIF(m.media_id,'') IS NOT NULL",
    [orgId, messageId]
  );
  if (!image) throw failure(404, 'Imagen del chat no encontrada.');
  return image;
}

async function getProof(client, orgId, image, lock = false) {
  const { rows } = await client.query(
    "SELECT id, order_id, order_ids, status, extracted_amount, extracted_reference, verification_method, bank_movement_id, " +
    creditForProof + " FROM payment_proofs p WHERE organization_id=$1 AND conversation_id=$2 AND media_id=$3 " +
    "ORDER BY (status='verified' OR bank_movement_id IS NOT NULL) DESC, id LIMIT 2 " + (lock ? 'FOR UPDATE' : ''),
    [orgId, image.conversation_id, image.media_id]
  );
  if (rows.length > 1) throw failure(409, 'Esta imagen tiene más de un registro. Revísalos en Evidencias.');
  return rows[0] || null;
}

const accountTransfer = "COALESCE(o.payment_method,'transferencia') IN ('transferencia','mixto') AND o.status <> 'voided'";

async function getOrders(client, orgId, image, orderId = null, accountPhones = null, orderIds = null) {
  const sql = [
    "SELECT o.*, oc.phone_number AS conversation_phone, EXISTS (SELECT 1 FROM bank_movements b WHERE b.organization_id=o.organization_id",
    "AND b.status='matched' AND (",
    "b.matched_orders @> jsonb_build_array(jsonb_build_object('source','bot','id',o.id)) OR",
    "b.matched_orders @> jsonb_build_array(jsonb_build_object('source','bot','id',o.id::text)))) AS bank_paid,",
    "(SELECT COUNT(*) FROM payment_proofs p WHERE p.organization_id=o.organization_id",
    "AND (p.order_id=o.id OR o.id=ANY(p.order_ids)) AND p.status<>'rejected') AS proof_count,",
    "(SELECT COALESCE(SUM(i.amount),0) FROM order_installments i WHERE i.organization_id=o.organization_id",
    "AND i.source='bot' AND i.order_id=o.id::text) AS installments",
    "FROM orders o LEFT JOIN conversations oc ON oc.id=o.conversation_id AND oc.organization_id=o.organization_id",
    "WHERE o.organization_id=$1 AND ($5::boolean OR o.conversation_id=$2 OR (length($3::text)>=8",
    "AND regexp_replace(COALESCE(NULLIF(o.customer_phone,''),oc.phone_number,''),'[^0-9]','','g')=$3)",
    "OR regexp_replace(split_part(split_part(COALESCE(NULLIF(o.customer_phone,''),oc.phone_number,''), '@', 1), ':', 1), '[^0-9]', '', 'g') = ANY($6::text[]))",
    "AND ($4::integer IS NULL OR o.id=$4) AND ($7::int[] IS NULL OR o.id=ANY($7)) AND o.status NOT IN ('draft','cancelado','cancelled','refunded')",
    "AND (o.status='paid' OR COALESCE(o.payment_method,'transferencia') IN ('transferencia','mixto'))",
    accountPhones ? "AND " + accountTransfer : "",
    orderIds ? "ORDER BY o.id" : "ORDER BY o.created_at DESC, o.id DESC",
  ].join(' ');
  return (await client.query(sql + (orderId || orderIds ? ' FOR UPDATE OF o' : ''), [
    orgId, image?.conversation_id, String(image?.phone_number || '').split(/[@:]/)[0].replace(/\D/g, ''), orderId,
    !image && (orderId != null || orderIds != null), accountPhones || [], orderIds,
  ])).rows;
}

function paid(order) {
  return order.status === 'paid' || order.bank_paid;
}

function balance(order) {
  return paid(order) ? 0 : Math.max(0, transferAmount(order) - Number(order.installments));
}

async function suggestVoucherFields(proof, readVoucher) {
  const fields = { amount: proof?.extracted_amount ?? null, reference: proof?.extracted_reference || null };
  const locked = proof?.bank_movement_id || ['verified', 'rejected'].includes(proof?.status);
  if (!readVoucher || locked || (fields.amount !== null && fields.reference)) return fields;

  const analysis = await readVoucher();
  if (!analysis?.is_payment_proof || (analysis.currency && analysis.currency.toUpperCase() !== 'CLP')) return fields;

  const { amount, reference } = analysis;
  if (fields.amount === null && Number.isInteger(amount) && amount > 0 && amount <= 2147483647) {
    fields.amount = amount;
  }
  if (!fields.reference && typeof reference === 'string' && reference.length <= 120
    && reference.replace(/[^A-Za-z0-9]/g, '').length >= 4) {
    fields.reference = reference;
  }
  return fields;
}

async function getContext(pool, orgId, messageId, readVoucher) {
  const image = await getImage(pool, orgId, messageId);
  const [proof, orders] = await Promise.all([getProof(pool, orgId, image), getOrders(pool, orgId, image)]);
  return {
    proof,
    suggestedFields: await suggestVoucherFields(proof, readVoucher && (() => readVoucher(image.media_id))),
    orders: orders.map(order => ({
      id: order.id, date: order.created_at, total: Number(order.total_price),
      balance: balance(order), paid: paid(order), proofCount: Number(order.proof_count),
    })),
  };
}

function paymentFields(input) {
  const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
  const normalized = reference.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const amount = input.amount;
  if (reference.length > 120 || normalized.length < 4 || !Number.isSafeInteger(amount) || amount < 1 || amount > 2147483647) {
    throw failure(400, 'Ingresa el monto y el número de operación del comprobante.');
  }
  return { amount, reference, normalized };
}

async function assertUniqueTransfer(client, orgId, proofId, { amount, normalized }, orderId = null) {
  const { rows: [duplicate] } = await client.query(
    "SELECT 1 FROM payment_proofs WHERE organization_id=$1 AND id<>$2 AND status='verified' " +
    "AND regexp_replace(upper(extracted_reference),'[^A-Z0-9]','','g')=$3 AND extracted_amount=$4 " +
    "UNION ALL SELECT 1 FROM bank_movements WHERE organization_id=$1 AND status='matched' " +
    "AND regexp_replace(upper(doc_number),'[^A-Z0-9]','','g')=$3 AND amount=$4 AND ($5::integer IS NULL OR NOT (" +
    "COALESCE(matched_orders,'[]'::jsonb) @> jsonb_build_array(jsonb_build_object('source','bot','id',$5::integer)) OR " +
    "COALESCE(matched_orders,'[]'::jsonb) @> jsonb_build_array(jsonb_build_object('source','bot','id',$5::text)))) LIMIT 1",
    [orgId, proofId, normalized, amount, orderId]
  );
  if (duplicate) throw failure(409, 'Esta transferencia ya figura verificada o conciliada.');
}

async function assertUnsettledProof(client, orgId, orderId, proofId) {
  const { rows: [settled] } = await client.query(
    "SELECT 1 FROM payment_proofs WHERE organization_id=$1 AND (order_id=$2 OR $2=ANY(order_ids)) " +
    "AND id<>$3 AND status='verified' AND verification_method IS DISTINCT FROM 'chat_installment' LIMIT 1",
    [orgId, orderId, proofId]
  );
  if (settled) throw failure(409, 'El pedido ya tiene un comprobante que acredita el saldo.');
}

async function settleOrder(client, orgId, userId, order, proofId, amount) {
  await client.query(
    "UPDATE orders SET status='paid', payment_method=COALESCE(payment_method,'transferencia'), " +
    "payment_marked_at=COALESCE(payment_marked_at,NOW()), payment_marked_by=$3, updated_at=NOW() " +
    "WHERE organization_id=$1 AND id=$2",
    [orgId, order.id, userId ?? null]
  );
  await recordPaymentHistory(client, {
    orgId, source: 'bot', order, action: 'verified', amount, actorId: userId, proofId,
  });
}

async function recordCredit(client, orgId, proofId, order, credit) {
  if (credit <= 0) return;
  await client.query(
    `INSERT INTO payment_account_credits (proof_id, organization_id, order_id, customer_phone, customer_name, amount)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [proofId, orgId, order.id, order.customer_phone || order.conversation_phone, order.customer_name, credit]
  );
}

async function verify(client, orgId, userId, order, proof, input, { allowUnlinked = false } = {}) {
  if (proof.order_id !== order.id && !(allowUnlinked && proof.order_id == null)) throw failure(409, 'Vincula el comprobante a este pedido antes de verificarlo.');
  const fields = paymentFields(input);
  const { amount, reference } = fields;
  await assertUniqueTransfer(client, orgId, proof.id, fields, order.id);
  let method = 'chat_evidence';
  let credit = 0;
  if (!paid(order)) {
    const remaining = transferAmount(order) - await installmentTotal(client, orgId, 'bot', order.id);
    if (remaining <= 0) throw failure(409, 'El pedido ya no tiene saldo pendiente de transferencia.');
    await assertUnsettledProof(client, orgId, order.id, proof.id);
    if (amount < remaining) {
      await recordInstallmentInTransaction(client, orgId, userId, {
        source: 'bot', id: order.id, amount, method: 'transferencia', requestId: randomUUID(),
      });
      method = 'chat_installment';
    } else {
      await settleOrder(client, orgId, userId, order, proof.id, remaining);
      method = 'chat_payment';
      credit = amount - remaining;
      await recordCredit(client, orgId, proof.id, order, credit);
    }
  }
  const { rows: [verified] } = await client.query(
    "UPDATE payment_proofs SET status='verified', verification_method=$3, extracted_amount=$4, extracted_reference=$5, order_id=$6 " +
    "WHERE organization_id=$1 AND id=$2 RETURNING id, order_id, status, verification_method, extracted_amount, extracted_reference",
    [orgId, proof.id, method, amount, reference, order.id]
  );
  return { ...verified, credit_amount: credit };
}

async function updateFromChat(pool, orgId, userId, messageId, input) {
  const { orderId, action } = input || {};
  if (!Number.isInteger(orderId) || orderId < 1 || orderId > 2147483647 || !['link', 'verify', 'reject'].includes(action)) {
    throw failure(400, 'Selecciona un pedido válido.');
  }
  return withProofTransaction(pool, orgId, async client => {
    const image = await getImage(client, orgId, messageId);
    const [order] = await getOrders(client, orgId, image, orderId);
    if (!order) throw failure(404, 'Pedido del cliente no encontrado.');
    let proof = await getProof(client, orgId, image, true);
    if (proof?.order_ids?.length > 1) {
      throw failure(409, 'Revisa este comprobante de varios pedidos desde Cobranza.');
    }
    if (action === 'reject') {
      if (!proof || proof.order_id !== order.id || proof.status === 'verified' || proof.bank_movement_id) {
        throw failure(409, 'Solo puedes descartar un voucher pendiente vinculado a este pedido.');
      }
      proof = (await client.query(
        "UPDATE payment_proofs SET status='rejected' WHERE organization_id=$1 AND id=$2 " +
        "RETURNING id, order_id, status, verification_method",
        [orgId, proof.id]
      )).rows[0];
    } else if (proof?.status === 'verified' || proof?.bank_movement_id) {
      if (proof.order_id !== order.id) throw failure(409, 'El comprobante ya se verificó en otro pedido.');
    } else if (action === 'verify') {
      if (!proof || proof.status === 'rejected') throw failure(409, 'Vincula un comprobante pendiente antes de verificarlo.');
      proof = await verify(client, orgId, userId, order, proof, input);
    } else if (proof?.status === 'rejected') {
      throw failure(409, 'El comprobante está rechazado. Revísalo en Evidencias.');
    } else if (proof) {
      proof = (await client.query(
        "UPDATE payment_proofs SET order_id=$3, status='pending', amount_matches=NULL, verification_method='chat_pending' " +
        "WHERE organization_id=$1 AND id=$2 RETURNING id, order_id, status, verification_method, extracted_amount, extracted_reference",
        [orgId, proof.id, order.id]
      )).rows[0];
    } else {
      proof = (await client.query(
        "INSERT INTO payment_proofs (organization_id,conversation_id,order_id,media_id,customer_phone,customer_name,verification_method) " +
        "VALUES ($1,$2,$3,$4,$5,$6,'chat_pending') RETURNING id, order_id, status, verification_method",
        [orgId, image.conversation_id, order.id, image.media_id, image.phone_number, image.contact_name]
      )).rows[0];
    }
    return proof;
  });
}

async function withProofTransaction(pool, orgId, update) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('chat-payment-proofs'), $1::integer)", [orgId]);
    const proof = await update(client);
    await client.query('COMMIT');
    return proof;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function getAccountProof(client, orgId, proofId, lock = false) {
  const { rows: [proof] } = await client.query(
      `SELECT p.id, p.order_id, p.order_ids, p.status, p.bank_movement_id, p.verification_method,
              p.extracted_amount, p.extracted_reference, p.conversation_id,
              p.customer_phone, c.phone_number AS conversation_phone, ${creditForProof}
         FROM payment_proofs p
         LEFT JOIN conversations c ON c.id=p.conversation_id AND c.organization_id=p.organization_id
        WHERE p.organization_id=$1 AND p.id=$2
        ${lock ? 'FOR UPDATE OF p' : ''}`,
      [orgId, proofId]
  );
  if (!proof) throw failure(404, 'Comprobante no encontrado.');
  return proof;
}

async function getAccountProofDetails(pool, orgId, proofId) {
  if (!validId(proofId)) throw failure(400, 'Comprobante inválido.');
  const proof = await getAccountProof(pool, orgId, proofId);
  const phones = [proof.customer_phone, proof.conversation_phone].map(phone).filter(Boolean)
    .flatMap(number => /^569\d{8}$/.test(number) ? [number, number.slice(2)] : [number]);
  const can_link = canLink(proof);
  const [orders, { rows: history }] = await Promise.all([
    can_link ? getOrders(pool, orgId, { conversation_id: proof.conversation_id }, null, phones) : [],
    pool.query(
      `SELECT p.id, p.order_id, p.order_ids, p.status, p.created_at, p.extracted_amount,
              p.bank_movement_id, ${creditForProof}
         FROM payment_proofs p
         LEFT JOIN conversations c ON c.id=p.conversation_id AND c.organization_id=p.organization_id
        WHERE p.organization_id=$1 AND (p.id=$2 OR p.conversation_id=$3 OR p.order_id=$5 OR $5=ANY(p.order_ids) OR p.order_ids && $6::int[] OR EXISTS (
          SELECT 1 FROM unnest(ARRAY[p.customer_phone,c.phone_number]) AS numbers(phone)
           WHERE regexp_replace(split_part(split_part(numbers.phone,'@',1),':',1),'[^0-9]','','g')=ANY($4::text[])
        ))
        ORDER BY p.created_at DESC NULLS LAST, p.id DESC`,
      [orgId, proofId, proof.conversation_id, phones, proof.order_id, linkedIds(proof)]
    ),
  ]);
  return {
    order_id: proof.order_id, order_ids: linkedIds(proof), status: proof.status, can_link,
    extracted_amount: proof.extracted_amount, extracted_reference: proof.extracted_reference,
    history: history.map(({ bank_movement_id, credit_amount, ...item }) => ({
      ...item, order_ids: linkedIds(item), can_link: canLink({ ...item, bank_movement_id, credit_amount }),
    })),
    orders: orders.map(order => ({
      id: order.id, label: `#DR-${order.id}`, charge_date: order.delivered_at || order.created_at,
      amount: Number(order.total_price), balance: balance(order), paid: paid(order),
    })),
  };
}

async function verifyFromAccounts(pool, orgId, userId, proofId, input) {
  const { orderId, orderIds, action = 'verify', expectedOrderId } = input || {};
  if (orderIds !== undefined) return updateAccountLinks(pool, orgId, userId, proofId, input);
  if (!validId(proofId) || !validId(orderId) || !['verify', 'link'].includes(action)
    || (action === 'link' && expectedOrderId !== null && !validId(expectedOrderId))) {
    throw failure(400, 'El comprobante o el pedido no es válido.');
  }

  return withProofTransaction(pool, orgId, async client => {
    const [order] = await getOrders(client, orgId, null, orderId, action === 'link' ? [] : null);
    if (!order) throw failure(404, 'Pedido no encontrado o no habilitado para verificar transferencias.');
    const proof = await getAccountProof(client, orgId, proofId, true);
    if (proof.order_ids?.length > 1) {
      throw failure(409, 'Actualiza la selección de pedidos desde Cobranza.');
    }
    const orderPhone = phone(order.customer_phone || order.conversation_phone);
    const matchesPhone = orderPhone && [proof.customer_phone, proof.conversation_phone].some(value => phone(value) === orderPhone);
    if (action === 'link') {
      if (!(proof.conversation_id != null && proof.conversation_id === order.conversation_id) && !matchesPhone) {
        throw failure(404, 'El comprobante no corresponde al cliente del pedido.');
      }
      if (!canLink(proof)) throw failure(409, 'El comprobante ya fue revisado o conciliado.');
      if (proof.order_id === order.id) return { order_id: order.id, status: proof.status };
      if (proof.order_id !== expectedOrderId) throw failure(409, 'El vínculo cambió. Vuelve a abrir el comprobante y revisa el pedido actual.');
      const { rows: [linked] } = await client.query(
        `UPDATE payment_proofs SET order_id=$3, status='pending', amount_matches=NULL, verification_method='chat_pending'
         WHERE organization_id=$1 AND id=$2 RETURNING order_id, status`,
        [orgId, proofId, order.id]
      );
      return linked;
    }
    if (proof.order_id != null && proof.order_id !== order.id) {
      throw failure(409, 'El comprobante está vinculado a otro pedido.');
    }
    if (proof.order_id == null) {
      if (!matchesPhone) {
        throw failure(404, 'El comprobante no corresponde al cliente del pedido.');
      }
    }
    if (proof.status === 'verified' && proof.order_id === order.id) {
      return { id: proof.id, order_id: order.id, status: proof.status,
        verification_method: proof.verification_method, credit_amount: proof.credit_amount };
    }
    if (proof.bank_movement_id || !['pending', 'pre_verified'].includes(proof.status)) {
      throw failure(409, 'El comprobante ya fue revisado.');
    }
    return verify(client, orgId, userId, order, proof, input, { allowUnlinked: true });
  });
}

function belongsToProof(order, proof) {
  if (proof.conversation_id != null && proof.conversation_id === order.conversation_id) return true;
  const orderPhone = phone(order.customer_phone || order.conversation_phone);
  return orderPhone && [proof.customer_phone, proof.conversation_phone].some(value => phone(value) === orderPhone);
}

async function updateAccountLinks(pool, orgId, userId, proofId, input) {
  const { orderIds, expectedOrderIds, expectedBalance, action = 'verify' } = input;
  const validIds = ids => Array.isArray(ids) && ids.length <= 50
    && ids.every(validId) && new Set(ids).size === ids.length;
  if (!validId(proofId) || !validIds(orderIds) || !validIds(expectedOrderIds)
    || !['link', 'verify'].includes(action) || !orderIds.length || (action === 'verify' && orderIds.length < 2)) {
    throw failure(400, 'Selecciona pedidos válidos.');
  }

  return withProofTransaction(pool, orgId, async client => {
    const orders = await getOrders(client, orgId, null, null, [], orderIds);
    const proof = await getAccountProof(client, orgId, proofId, true);
    const existing = linkedIds(proof);
    if (orders.length !== orderIds.length || orders.some(order => !belongsToProof(order, proof))) {
      throw failure(404, 'Algún pedido no corresponde al cliente o no admite pagos por transferencia.');
    }

    if (action === 'link') {
      if (!canLink(proof)) throw failure(409, 'El comprobante ya fue revisado o conciliado.');
      if (sameIds(orderIds, existing)) return { order_id: proof.order_id, order_ids: existing, status: proof.status };
      if (!sameIds(expectedOrderIds, existing)) throw failure(409, 'El vínculo cambió. Vuelve a abrir el comprobante.');
      if (orderIds.length > 1 && orders.some(order => balance(order) <= 0)) {
        throw failure(409, 'Selecciona solamente pedidos con saldo pendiente de transferencia.');
      }
      const { rows: [linked] } = await client.query(
        `UPDATE payment_proofs SET order_id=$3, order_ids=$4, status='pending',
                 amount_matches=NULL, verification_method='chat_pending'
           WHERE organization_id=$1 AND id=$2 RETURNING order_id, status`,
        [orgId, proofId, orderIds[0], orderIds.length > 1 ? orderIds : null]
      );
      return { ...linked, order_ids: orderIds };
    }

    if (!sameIds(orderIds, existing) || !sameIds(expectedOrderIds, existing)) {
      throw failure(409, 'Guarda el vínculo con estos pedidos antes de verificar el comprobante.');
    }
    const fields = paymentFields(input);
    if (proof.status === 'verified' && proof.verification_method === 'chat_payment'
      && Number(proof.extracted_amount) === fields.amount && proof.extracted_reference === fields.reference) {
      return { ...proof, order_ids: existing };
    }
    if (!canLink(proof)) throw failure(409, 'El comprobante ya fue revisado o conciliado.');
    await assertUniqueTransfer(client, orgId, proofId, fields);

    const allocations = [];
    for (const order of orders) {
      const remaining = transferAmount(order) - await installmentTotal(client, orgId, 'bot', order.id);
      if (paid(order) || remaining <= 0) throw failure(409, 'Cambió el saldo de un pedido. Vuelve a abrir el comprobante.');
      await assertUnsettledProof(client, orgId, order.id, proofId);
      allocations.push({ order, remaining });
    }
    const total = allocations.reduce((sum, allocation) => sum + allocation.remaining, 0);
    if (total !== expectedBalance) throw failure(409, 'Cambió el saldo de los pedidos. Vuelve a abrir el comprobante.');
    if (fields.amount < total) throw failure(400, 'La transferencia debe cubrir el saldo total de los pedidos seleccionados.');

    for (const { order, remaining } of allocations) {
      await settleOrder(client, orgId, userId, order, proofId, remaining);
    }
    const credit = fields.amount - total;
    await recordCredit(client, orgId, proofId, orders.find(order => order.id === proof.order_id), credit);
    const { rows: [verified] } = await client.query(
      `UPDATE payment_proofs SET status='verified', verification_method='chat_payment',
               extracted_amount=$3, extracted_reference=$4
         WHERE organization_id=$1 AND id=$2
         RETURNING id, order_id, order_ids, status, verification_method, extracted_amount, extracted_reference`,
      [orgId, proofId, fields.amount, fields.reference]
    );
    return { ...verified, credit_amount: credit };
  });
}

async function getPdfMessage(client, orgId, messageId) {
  const { rows: [message] } = await client.query(
    `SELECT m.id, m.media_id, m.conversation_id, m.created_at, c.phone_number, c.contact_name
       FROM messages m JOIN conversations c ON c.id=m.conversation_id
      WHERE c.organization_id=$1 AND m.id=$2 AND m.direction='inbound'
        AND m.type='document' AND NULLIF(m.media_id,'') IS NOT NULL`,
    [orgId, messageId]
  );
  if (!message) throw failure(404, 'Documento del chat no encontrado.');
  return message;
}

async function findTransferProof(client, orgId, { customerPhone, amount, reference, date }, pdfOnly = false) {
  const number = phone(customerPhone);
  const operatorId = String(reference || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!number || operatorId.length < 4 || !amount || !date) return null;
  const phones = /^569\d{8}$/.test(number) ? [number, number.slice(2)] : [number];
  const { rows: [proof] } = await client.query(
    `SELECT id, order_id, status FROM payment_proofs
      WHERE organization_id=$1 AND status<>'rejected'
        AND extracted_amount=$2 AND extracted_date=$3
        AND regexp_replace(upper(extracted_reference),'[^A-Z0-9]','','g')=$4
        AND regexp_replace(split_part(split_part(customer_phone,'@',1),':',1),'[^0-9]','','g')=ANY($5::text[])
        AND (NOT $6::boolean OR media_id LIKE 'resel-pdf:%')
      ORDER BY (status='verified') DESC, id LIMIT 1`,
    [orgId, amount, date, operatorId, phones, pdfOnly]
  );
  return proof || null;
}

async function getExistingPdfProof(client, orgId, message) {
  const { rows: [proof] } = await client.query(
    `SELECT id, order_id, status FROM payment_proofs
      WHERE organization_id=$1 AND media_id IN ($2,$3) AND conversation_id=$4 ORDER BY id LIMIT 1`,
    [orgId, `resel-pdf:${message.id}`, message.media_id, message.conversation_id]
  );
  return proof || null;
}

async function recordPdfProof(pool, orgId, messageId, analysis) {
  return withProofTransaction(pool, orgId, async client => {
    const message = await getPdfMessage(client, orgId, messageId);
    const mediaId = `resel-pdf:${messageId}`;
    const existing = await getExistingPdfProof(client, orgId, message);
    if (existing) return { ...existing, duplicate: true };
    const { amount, date, reference, bank, confidence } = analysis;
    const duplicate = await findTransferProof(client, orgId, { customerPhone: message.phone_number, amount, reference, date });
    if (duplicate) return { ...duplicate, duplicate: true };

    let order = null;
    if (analysis.recipientMatches && confidence === 'high' && amount && reference && date) {
      const number = phone(message.phone_number);
      const phones = /^569\d{8}$/.test(number) ? [number, number.slice(2)] : [number].filter(Boolean);
      const candidates = await getOrders(client, orgId, message, null, phones);
      const received = new Date(message.created_at).getTime();
      const transferDay = new Date(date).getTime();
      const matches = candidates.filter(candidate => {
        const created = new Date(candidate.created_at).getTime();
        return Number(candidate.proof_count) === 0 && balance(candidate) === amount
          && created <= received && created >= received - 60 * 86400000
          && transferDay >= created - 86400000 && transferDay <= received + 86400000
          && ['sent', 'nuevo', 'por_despachar', 'en_camino', 'asignado_ruta', 'entregado', 'payment_received'].includes(candidate.status);
      });
      if (matches.length === 1) order = matches[0];
    }
    const { rows: [proof] } = await client.query(
      `INSERT INTO payment_proofs (organization_id,conversation_id,order_id,media_id,customer_phone,
         customer_name,extracted_amount,extracted_date,extracted_bank,extracted_reference,ai_confidence,amount_matches,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending') RETURNING id,order_id,status`,
      [orgId, message.conversation_id, order?.id ?? null, mediaId, message.phone_number, message.contact_name,
        amount, date, bank, reference, confidence, order ? true : null]
    );
    return proof;
  });
}

module.exports = { getContext, updateFromChat, getAccountProofDetails, verifyFromAccounts,
  withProofTransaction, getPdfMessage, getExistingPdfProof, findTransferProof, recordPdfProof };
