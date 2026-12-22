export function phoneDigits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

export function matchesPhone(phone, query) {
  const digits = phoneDigits(phone);
  const localQuery = query.length === 11 && query.startsWith('56') ? query.slice(2) : query;
  return digits.includes(query) || digits.includes(localQuery);
}
