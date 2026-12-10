const express = require('express');
const { getPool } = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);
router.use(requireRole('owner', 'admin', 'supervisor'));

function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

router.get('/', async (req, res) => {
  try {
    const { start, end } = req.query;
    const hasPeriod = start != null || end != null;
    if (hasPeriod && (!isDate(start) || !isDate(end) || start > end)) {
      return res.status(400).json({ success: false, error: 'Período inválido' });
    }
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit)) || 100));
    const params = hasPeriod ? [req.orgId, start, end] : [req.orgId];
    const periodSql = hasPeriod ? `
      AND f.sent_at >= ($2::date::timestamp AT TIME ZONE 'America/Santiago')
      AND f.sent_at < (($3::date + 1)::timestamp AT TIME ZONE 'America/Santiago')` : '';
    const [{ rows }, { rows: [summary] }] = await Promise.all([
      getPool().query(
        `SELECT f.id, f.conversation_id, f.source, f.order_id, f.order_label,
                f.customer_phone, f.customer_name, f.status, f.score,
                f.sentiment, f.feedback_text, f.sent_at, f.replied_at,
                f.scheduled_for, f.last_error
           FROM customer_feedback_requests f
          WHERE f.organization_id = $1${periodSql}
          ORDER BY ${hasPeriod ? "(f.status = 'replied') DESC," : ''} COALESCE(f.replied_at, f.sent_at, f.scheduled_for) DESC, f.id DESC
          LIMIT $${params.length + 1}`,
        [...params, limit]
      ),
      getPool().query(
        `SELECT COUNT(*) FILTER (WHERE sent_at IS NOT NULL)::int AS sent,
                COUNT(*) FILTER (WHERE status = 'replied')::int AS responses,
                COUNT(score)::int AS scored,
                COUNT(*) FILTER (WHERE status = 'sent')::int AS awaiting,
                COUNT(*) FILTER (WHERE sentiment = 'positive')::int AS positive,
                COUNT(*) FILTER (WHERE sentiment = 'negative')::int AS negative,
                ROUND(AVG(score)::numeric, 2) AS average_score
           FROM customer_feedback_requests f
          WHERE f.organization_id = $1${periodSql}`,
        params
      ),
    ]);
    res.set?.('Cache-Control', 'no-store');
    res.json({ success: true, summary, feedback: rows });
  } catch (error) {
    res.status(500).json({ success: false, error: 'No se pudo cargar el feedback' });
  }
});

module.exports = router;
