const evolution = require('./evolution-whatsapp');

const causes = {
  EVOLUTION_NOT_CONFIGURED: [503, 'Falta configurar la conexión de Evolution en Ajustes.'],
  EVOLUTION_AUTH_FAILED: [503, 'Evolution rechazó las credenciales de esta línea. Revisa su configuración en Ajustes.'],
  EVOLUTION_INSTANCE_MISSING: [503, 'Evolution no encuentra la instancia de esta línea. Revisa su conexión en Ajustes.'],
  EVOLUTION_DISCONNECTED: [503, 'WhatsApp está desconectado. Vuelve a vincular la línea en Ajustes.'],
  EVOLUTION_CONNECTING: [503, 'La línea de WhatsApp aún se está conectando.'],
  EVOLUTION_INVALID_RECIPIENT: [422, 'Evolution no reconoce el número del cliente en WhatsApp. Revisa el número.'],
  EVOLUTION_RATE_LIMITED: [503, 'Evolution limitó temporalmente los envíos. Espera antes de intentar de nuevo.'],
  EVOLUTION_TIMEOUT: [504, 'Evolution tardó demasiado en responder. Revisa el chat antes de reenviar.'],
  EVOLUTION_UNAVAILABLE: [503, 'Resel no pudo comunicarse con Evolution. Revisa el chat antes de reenviar.'],
  EVOLUTION_REQUEST_REJECTED: [502, 'Evolution rechazó la solicitud de envío.'],
  EVOLUTION_SEND_UNCONFIRMED: [502, 'Evolution devolvió un error y el envío quedó sin confirmar. Revisa el chat antes de reenviar.'],
};

async function diagnoseSendError(err, config) {
  const providerStatus = err.response?.status ?? null;
  const payload = err.response?.data;
  const details = payload?.response?.message ?? payload?.message;
  const entries = Array.isArray(details) ? details : [details];
  const description = entries.map(entry => typeof entry === 'string' ? entry : entry?.message || '').join(' ');
  let code;
  let connectionState = null;

  if (err.code === 'EVOLUTION_NOT_CONFIGURED') {
    code = 'EVOLUTION_NOT_CONFIGURED';
  } else if ([401, 403].includes(providerStatus)) {
    code = 'EVOLUTION_AUTH_FAILED';
  } else if (/instance.{0,120}(does not exist|not found)|(?:not found|unknown) instance/i.test(description)) {
    code = 'EVOLUTION_INSTANCE_MISSING';
  } else if (entries.some(entry => entry?.exists === false) ||
    /(?:number|recipient).{0,100}(?:not (?:registered|on whatsapp)|does not exist)|invalid (?:phone|recipient|number)/i.test(description)) {
    code = 'EVOLUTION_INVALID_RECIPIENT';
  } else if (/connection (?:closed|lost)|instance (?:is )?(?:disconnected|not connected)|logged out/i.test(description)) {
    code = 'EVOLUTION_DISCONNECTED';
  } else if (providerStatus === 429) {
    code = 'EVOLUTION_RATE_LIMITED';
  } else if (['ECONNABORTED', 'ETIMEDOUT'].includes(err.code) || providerStatus === 504) {
    code = 'EVOLUTION_TIMEOUT';
  } else if (!providerStatus) {
    code = 'EVOLUTION_UNAVAILABLE';
  } else if (providerStatus >= 500) {
    code = 'EVOLUTION_SEND_UNCONFIRMED';
    try {
      const state = await evolution.getConnectionState(config, { timeout: 2500 });
      if (state?.instance?.state || state?.state || state?.status) {
        const normalized = evolution.normalizeConnectionState(state);
        if (['connected', 'disconnected', 'connecting', 'pending'].includes(normalized)) connectionState = normalized;
      }
      if (connectionState === 'disconnected') code = 'EVOLUTION_DISCONNECTED';
      if (connectionState === 'connecting' || connectionState === 'pending') code = 'EVOLUTION_CONNECTING';
    } catch {
      connectionState = 'unverified';
    }
  } else {
    code = 'EVOLUTION_REQUEST_REJECTED';
  }

  const [status, explanation] = causes[code];
  const lastDigits = String(config.phone_number || config.display_phone_number || '').replace(/\D/g, '').slice(-4);
  const line = lastDigits.length === 4 ? `Evolution · línea terminada en ${lastDigits}` : 'Evolution';
  return { code, status, providerStatus, connectionState, message: `${line}. ${explanation}` };
}

module.exports = { diagnoseSendError };
