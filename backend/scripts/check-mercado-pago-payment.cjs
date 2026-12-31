const TOKEN_VARIABLE = 'MERCADO_PAGO_ACCESS_TOKEN';
const PAYMENTS_URL = 'https://api.mercadopago.com/v1/payments/';

async function checkPayment(operationId, expectedAmount, accessToken) {
  const response = await fetch(PAYMENTS_URL + operationId, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    await response.body?.cancel();
    return { result: 'api_error', httpStatus: response.status };
  }

  const payment = await response.json();
  const identityMatches = String(payment.id) === operationId;
  const amountMatches = payment.transaction_amount === expectedAmount && payment.currency_id === 'CLP';

  return {
    result: identityMatches && amountMatches ? 'matched' : 'mismatch',
    httpStatus: response.status,
    operationId: String(payment.id),
    amount: payment.transaction_amount,
    currency: payment.currency_id,
    status: payment.status,
    paymentType: payment.payment_type_id,
  };
}

async function main() {
  const [operationId, expectedAmountInput, ...extraArguments] = process.argv.slice(2);
  const expectedAmount = Number(expectedAmountInput);
  if (!/^\d{1,20}$/.test(operationId ?? '') ||
      !/^\d+$/.test(expectedAmountInput ?? '') ||
      !Number.isSafeInteger(expectedAmount) || expectedAmount <= 0 || extraArguments.length) {
    console.error('Uso: node scripts/check-mercado-pago-payment.cjs <operación> <monto-en-CLP>');
    process.exitCode = 2;
    return;
  }

  const accessToken = process.env[TOKEN_VARIABLE]?.trim();
  if (!accessToken) {
    console.error(`Falta configurar ${TOKEN_VARIABLE}.`);
    process.exitCode = 2;
    return;
  }

  try {
    const result = await checkPayment(operationId, expectedAmount, accessToken);
    console.log(JSON.stringify(result));
    if (result.result !== 'matched') process.exitCode = 1;
  } catch {
    console.error('No se pudo completar la consulta HTTPS a Mercado Pago.');
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { checkPayment };
