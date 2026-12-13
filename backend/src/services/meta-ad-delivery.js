const CLOSED = new Set(['ARCHIVED', 'DELETED']);

function selectable(item) {
  return !CLOSED.has(item.status) && !CLOSED.has(item.effective_status);
}

function deliveryPlan(snapshot, { adIds, amount, currency, keepOtherSets = false }) {
  const { account, campaign, adsets } = snapshot;
  if (campaign.status !== 'PAUSED') {
    throw new Error('Pausa la campaña en Meta antes de cambiar qué anuncios se entregan.');
  }
  if (account.currency !== currency || Number(campaign.daily_budget) > 0
    || Number(campaign.lifetime_budget) > 0 || campaign.is_adset_budget_sharing_enabled) {
    throw new Error('La activación requiere la moneda confirmada y presupuestos diarios independientes por conjunto.');
  }
  const selected = new Set(adIds);
  const activeSets = adsets.filter(set => selectable(set) && set.ads.some(ad => selected.has(ad.id) && selectable(ad)));
  const selectedAds = activeSets.flatMap(set => set.ads.filter(ad => selected.has(ad.id) && selectable(ad)));
  if (!selected.size || selectedAds.length !== selected.size) {
    throw new Error('Hay anuncios seleccionados que ya no están disponibles en esta campaña.');
  }
  if (activeSets.some(set => !Number.isSafeInteger(Number(set.daily_budget)) || Number(set.daily_budget) <= 0
    || Number(set.lifetime_budget) > 0)) {
    throw new Error('Cada conjunto elegido debe tener un presupuesto diario vigente.');
  }
  const dailyBudget = activeSets.reduce((total, set) => total + Number(set.daily_budget), 0);
  if (!Number.isSafeInteger(amount) || dailyBudget !== amount) {
    throw new Error('El presupuesto de los conjuntos cambió. Revísalo antes de activar.');
  }
  const changes = [];
  for (const set of adsets.filter(selectable)) {
    const enabled = activeSets.includes(set);
    const status = enabled ? 'ACTIVE' : 'PAUSED';
    if ((enabled || !keepOtherSets) && set.status !== status) changes.push({ ...set, status });
    if (enabled || keepOtherSets) {
      for (const ad of set.ads.filter(selectable)) {
        const status = selected.has(ad.id) ? 'ACTIVE' : 'PAUSED';
        if (ad.status !== status) changes.push({ ...ad, status });
      }
    }
  }
  return changes;
}

async function launchDelivery({ read, update }, selection) {
  let snapshot = await read();
  const changes = deliveryPlan(snapshot, selection);
  // Apply pauses before arming the selected entities. Their parent remains paused.
  for (const status of ['PAUSED', 'ACTIVE']) {
    const phase = changes.filter(change => change.status === status);
    const results = await Promise.allSettled(phase.map(change => update(change.id, status)));
    const failed = results.findIndex(result => result.status === 'rejected');
    if (failed !== -1) {
      throw new Error(`${phase[failed].name}: ${results[failed].reason.message}. La campaña no se activó.`);
    }
  }
  snapshot = await read();
  if (deliveryPlan(snapshot, selection).length) {
    throw new Error('Meta aún no confirma el estado de los conjuntos y anuncios. La campaña no se activó.');
  }
  try {
    await update(snapshot.campaign.id, 'ACTIVE');
    const live = await read();
    const otherAdDelivering = selection.keepOtherSets && live.adsets.some(set =>
      set.ads.some(ad => ad.effective_status === 'ACTIVE' && !selection.adIds.includes(ad.id)));
    if (live.campaign.status === 'ACTIVE' && !otherAdDelivering
      && !deliveryPlan({ ...live, campaign: { ...live.campaign, status: 'PAUSED' } }, selection).length) {
      return live;
    }
    throw new Error('Meta no confirmó la activación exacta solicitada.');
  } catch (error) {
    try {
      await update(snapshot.campaign.id, 'PAUSED');
      if ((await read()).campaign.status !== 'PAUSED') throw new Error('Estado sin confirmar');
    } catch {
      throw new Error(`${error.message} No se pudo confirmar que la campaña quedara pausada. Revisa el estado antes de reintentar.`);
    }
    throw new Error(`${error.message} Meta confirmó que la campaña quedó pausada.`);
  }
}

module.exports = { deliveryPlan, launchDelivery, selectable };
