const EXTRA_LOAD_KEY = '__routeLoadExtras';

function routeLoadExtras(checklist) {
  const extras = checklist?.[EXTRA_LOAD_KEY];
  return extras && typeof extras === 'object' && !Array.isArray(extras) ? extras : {};
}

function addLoadExtras(checklist, keys, revision) {
  const added = Object.fromEntries(keys.map(key => [key, { revision, reviewed: false }]));
  return { ...checklist, [EXTRA_LOAD_KEY]: { ...routeLoadExtras(checklist), ...added } };
}

function reviewLoadExtras(checklist, orders, activeKeys) {
  const extras = routeLoadExtras(checklist);
  if (orders.some(({ key, revision }) =>
    !activeKeys.has(key) || !Object.hasOwn(extras, key) || extras[key].revision !== revision)) return null;

  const reviewed = Object.fromEntries(orders.map(({ key }) => [key, { ...extras[key], reviewed: true }]));
  return { ...checklist, [EXTRA_LOAD_KEY]: { ...extras, ...reviewed } };
}

module.exports = { addLoadExtras, reviewLoadExtras, routeLoadExtras };

