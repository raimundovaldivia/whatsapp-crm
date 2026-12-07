const { addDays } = require('./business-date');
const { fold } = require('./product-identity');

const DAY = 86400000;
const between = (later, earlier) => (Date.parse(later) - Date.parse(earlier)) / DAY;
const percentile = (sorted, fraction) => sorted[Math.ceil(sorted.length * fraction) - 1];
const formatOf = product => {
  const name = fold(product);
  if (/\bcajas?\b/.test(name)) return 'caja';
  if (/\bbandejas?\b|\bpromo 60\b/.test(name)) return 'bandeja';
  return 'otros';
};

function buildRepurchaseDashboard(day, deliveries, profiles, preferences, hold, followups, queued = new Set()) {
  const formats = new Map();
  const cycles = new Map();
  const byPhone = new Map(profiles.map(profile => [profile.phone, profile]));
  const lastFollowup = new Map();
  const results = { sent: 0, replies: 0, buyers: 0 };
  const cohort = { eligible: 0, repeated: 0 };
  const cohortEnd = addDays(day, -30);
  const campaignStart = addDays(day, -29);
  const buyers = new Set();

  for (const [phone, entries] of deliveries) {
    const days = [...new Map([...entries].sort((a, b) => a.at - b.at).map(entry => [entry.date, entry])).values()];
    const last = days.at(-1);
    const gapSample = days.slice(-13);
    const gaps = gapSample.slice(1).map((entry, index) => between(entry.date, gapSample[index].date)).sort((a, b) => a - b);
    cycles.set(phone, { last, gaps });
    for (let i = 1; i < gapSample.length; i++) {
      const format = formatOf(gapSample[i - 1].product);
      if (!formats.has(format)) formats.set(format, []);
      formats.get(format).push(between(gapSample[i].date, gapSample[i - 1].date));
    }
    const [first, second] = days;
    if (first.date > cohortEnd) continue;
    cohort.eligible++;
    if (second && between(second.date, first.date) <= 30) cohort.repeated++;
  }
  for (const observations of formats.values()) observations.sort((a, b) => a - b);
  for (const followup of followups) {
    const at = new Date(followup.at).getTime();
    if (!Number.isFinite(at)) continue;
    lastFollowup.set(followup.phone, Math.max(lastFollowup.get(followup.phone) || 0, at));
    if (followup.result_status !== 'accepted' || followup.day < campaignStart) continue;
    results.sent++;
    if (followup.replied) results.replies++;
    if (deliveries.get(followup.phone)?.some(delivery => delivery.at > at && delivery.at <= at + 7 * DAY)) {
      buyers.add(followup.phone);
    }
  }
  results.buyers = buyers.size;

  const queue = [];
  for (const [phone, { last, gaps }] of cycles) {
    const profile = byPhone.get(phone);
    const declared = preferences.get(phone);
    const format = formatOf(last.product);
    const comparison = format === 'otros' ? [] : formats.get(format) || [];
    const history = gaps.length >= 2;
    const source = history ? 'history' : declared ? 'declared' : comparison.length >= 20 ? 'format' : null;
    const interval = history ? percentile(gaps, 0.5) : declared || (source && percentile(comparison, 0.5));
    if (!interval) continue;
    const elapsed = between(day, last.date);
    const daysLate = elapsed - interval;
    if (daysLate < 0) continue;
    const riskSample = gaps.length >= 8 ? gaps : history && comparison.length >= 20 ? comparison : [];
    const p80 = percentile(riskSample, 0.8);
    const p90 = percentile(riskSample, 0.9);
    const risk = elapsed > p90 ? 'high' : elapsed > p80 ? 'risk' : 'due';
    let holdReason = null;
    if (profile.optOut) holdReason = 'opt_out';
    else if (hold.has(phone) || profile.lastDate > last.date) holdReason = 'order';
    else if ((lastFollowup.get(phone) || 0) >= last.at) holdReason = 'already_contacted';
    else if (profile.recentReply) holdReason = 'reply';
    else if (profile.recentOutreach) holdReason = 'recent_campaign';
    else if (queued.has(phone)) holdReason = 'queued';
    queue.push({ phone, name: profile.name, lastDelivery: last.date, deliveryAt: new Date(last.at).toISOString(),
      product: last.product, orders: profile.orders, interval, daysLate, source, risk, holdReason });
  }
  const severity = { high: 2, risk: 1, due: 0 };
  queue.sort((a, b) => Number(!!a.holdReason) - Number(!!b.holdReason) || severity[b.risk] - severity[a.risk] || b.daysLate - a.daysLate);
  return { day, cohort, results, queue, customers: [...cycles.keys()].map(phone => ({ phone, name: byPhone.get(phone).name, declared: preferences.get(phone) ?? null })) };
}

module.exports = { buildRepurchaseDashboard };
