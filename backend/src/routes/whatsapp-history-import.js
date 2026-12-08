const router = require('express').Router();
const { requireRole } = require('../middleware/auth');
const { getPool } = require('../db/database');
const history = require('../services/whatsapp-history-import');

router.use(requireRole('owner', 'admin'));

router.get('/channels', async (req, res) => {
  try {
    const channels = await history.listChannels(getPool(), req.orgId);
    res.json({ channels });
  } catch (error) {
    console.error('[Importación WhatsApp] canales:', error.code || error.name);
    res.status(500).json({ error: 'No se pudieron cargar los canales de despacho.' });
  }
});

router.post('/:action(preview|apply)', async (req, res) => {
  try {
    const { channelId, history: input } = req.body || {};
    if (!Number.isSafeInteger(channelId) || channelId < 1 || channelId > 2147483647) {
      return res.status(400).json({ error: 'Selecciona un canal de despacho.' });
    }
    const parsed = history.normalizeHistory(input);
    const result = await history.importHistory(getPool(), req.orgId, channelId, parsed, req.params.action === 'apply');
    res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('[Importación WhatsApp] historial:', error.code || error.name);
    res.status(500).json({ error: 'No se pudo importar el historial. Puedes volver a intentarlo.' });
  }
});

module.exports = router;
