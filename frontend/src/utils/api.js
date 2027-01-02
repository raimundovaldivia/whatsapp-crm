import axios from 'axios';
import { authSession } from './browser-session.js';
import { installSessionInterceptors } from './auth-session.mjs';

// En producción VITE_BACKEND_URL = URL del backend de Railway (ej: https://whatsapp-crm-api-production-f804.up.railway.app)
// En desarrollo = localhost:3001
const BASE_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3001';

const api = axios.create({ baseURL: `${BASE_URL}/api`, timeout: 12000 });

installSessionInterceptors(api, authSession, () => new axios.CanceledError('La sesión cambió'));

export const authAPI = {
  register: (data) => api.post('/auth/register', data).then(r => r.data.data),
  login: (data) => api.post('/auth/login', data).then(r => r.data.data),
  me: () => api.get('/auth/me').then(r => r.data.data),
  organizations: () => api.get('/auth/organizations').then(r => r.data.data),
  verifyOrganizations: password => api.post('/auth/verify-organizations', { password }).then(r => r.data.data),
  switchOrganization: organizationId => api.post('/auth/switch-organization', { organizationId }).then(r => r.data.data),
};

export const setupAPI = {
  status: () => api.get('/setup/status').then(r => r.data.data),
  connectWhatsApp: (data) => api.post('/setup/whatsapp', data).then(r => r.data),
  shopifyStatus: () => api.get('/setup/shopify-status').then(r => r.data),
  whatsappStatus: () => api.get('/setup/whatsapp-status').then(r => r.data),
  complete: () => api.post('/setup/complete').then(r => r.data),
  getShopifyAuthUrl: (shop) => api.get(`/shopify-oauth/auth-url?shop=${shop}`).then(r => r.data),
};

export const conversationsAPI = {
  getAll: () => api.get('/conversations', { timeout: 30000 }).then(r => r.data.data),
  getInboxPage: (limit, before, signal) => api.get('/conversations', {
    params: { inboxLimit: limit, inboxBefore: before || undefined }, signal, timeout: 30000,
  }).then(r => r.data),
  getByPhone: (phone) => api.get('/conversations/search-by-phone', { params: { phone } }).then(r => r.data.conversations || []),
  getProfilePicture: (id, { signal } = {}) => api.get(`/conversations/${id}/profile-picture`, { signal }).then(r => r.data.data),
  getMessages: (id, { preview = false } = {}) => api.get(`/conversations/${id}/messages`, {
    timeout: 30000,
    params: preview ? { preview: 1 } : undefined,
  }).then(r => r.data.data),
  getMedia: (mediaId, { signal } = {}) => {
    const bytes = new TextEncoder().encode(mediaId);
    const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return api.get(`/conversations/media/${encoded}`, {
      responseType: 'blob', timeout: 30000, signal,
    }).then(r => r.data);
  },
  setReaction: (id, messageId, emoji) => api.put(`/conversations/${id}/messages/${messageId}/reaction`, { emoji }).then(r => r.data.data),
  sendMessage: (id, text, replyToMessageId) => api.post(`/conversations/${id}/messages`, { text, replyToMessageId }).then(r => r.data.data),
  sendQueuedReply: (id, messageId) => api.post(`/conversations/${id}/messages/${messageId}/send-now`).then(r => r.data.data),
  cancelQueuedMessage: (id, messageId) => api.delete(`/conversations/${id}/messages/${messageId}/queue`).then(r => r.data.data),
  createTrackingLink: (id, url, kind = 'other') => api.post(`/conversations/${id}/tracking-links`, { url, kind }).then(r => r.data.data),
  setLimboReason: (id, reason, note = '') => api.patch(`/conversations/${id}/limbo-reason`, { reason, note }).then(r => r.data.data),
  listStickers: () => api.get('/conversations/stickers').then(r => r.data.data),
  sendMedia: (id, data) => api.post(`/conversations/${id}/media`, data, { timeout: 120000 }).then(r => r.data.data),
  getPaymentOptions: (id, options) => api.get(`/conversations/${id}/payment-options`, options).then(r => r.data.data),
  sendPaymentOptions: (id) => api.post(`/conversations/${id}/payment-options`).then(r => r.data.data),
  setAgentMode: (id, mode) => api.patch(`/conversations/${id}/agent-mode`, { mode }).then(r => r.data.data),
  markAsRead: (id) => api.patch(`/conversations/${id}/read`),
  getOrders: (id) => api.get(`/conversations/${id}/orders`).then(r => r.data.data),
  sendEscalationFeedback: (id, feedback) => api.post(`/conversations/${id}/escalation-feedback`, { feedback }).then(r => r.data),
  deleteMessage: (id, messageId) => api.delete(`/conversations/${id}/messages/${messageId}`).then(r => r.data.data),
  deleteMessages: (id) => api.delete(`/conversations/${id}/messages`).then(r => r.data),
  startConversation: (data) => api.post('/conversations/start', data).then(r => r.data),
  sendTemplate: (id, data) => api.post(`/conversations/${id}/send-template`, data).then(r => r.data),
  getUnanswered: (hours = 48) => api.get(`/conversations/unanswered?hours=${hours}`).then(r => r.data),
  retryUnanswered: (hours = 48) => api.post('/conversations/retry-unanswered', { hours }, { timeout: 120000 }).then(r => r.data),
};

export const settingsAPI = {
  testBot: (data) => api.post('/settings/test-bot', data, { timeout: 30000 }).then(r => r.data),
};

export const assistantAPI = {
  chat:           (data) => api.post('/assistant/chat', data, { timeout: 40000 }).then(r => r.data),
  getHistory:     ()     => api.get('/assistant/history').then(r => r.data),
  clearHistory:   ()     => api.delete('/assistant/history').then(r => r.data),
};

// Store context and delivery info — now served from /api/settings
export const storeSettingsAPI = {
  getStoreContext:  () => api.get('/settings/store-context', { timeout: 20000 }).then(r => r.data),
  saveStoreContext: (context) => api.post('/settings/store-context', { context }).then(r => r.data),
  syncStoreContext: () => api.post('/settings/store-context/sync', {}, { timeout: 30000 }).then(r => r.data),
  getDeliveryInfo:  () => api.get('/settings/delivery-info').then(r => r.data),
  saveDeliveryInfo: (info) => api.post('/settings/delivery-info', info).then(r => r.data),
};

export const templatesAPI = {
  getAll:    () => api.get('/templates').then(r => r.data),
  getAutomation: () => api.get('/templates/automation').then(r => r.data),
  saveAutomation: (assignments) => api.put('/templates/automation', { assignments }).then(r => r.data),
  create:    (data) => api.post('/templates', data).then(r => r.data),
  delete:    (name) => api.delete(`/templates/${encodeURIComponent(name)}`).then(r => r.data),
  generate:  (goal, category = 'MARKETING', language = 'es') =>
               api.post('/templates/generate', { goal, category, language }, { timeout: 30000 }).then(r => r.data),
};

export const ordersAPI = {
  getAll:      () => api.get('/orders').then(r => r.data.data),
  history:     (phone, { signal } = {}) => api.get(`/orders/history/${encodeURIComponent(phone)}`, { signal }).then(r => r.data.data),
  getStats:    () => api.get('/orders/stats').then(r => r.data.data),
  getById:     (id) => api.get(`/orders/${id}`).then(r => r.data.data),
  setStatus:   (id, status) => api.patch(`/orders/${id}/status`, { status }).then(r => r.data.data),
  resendLink:  (id) => api.post(`/orders/${id}/resend-link`).then(r => r.data),
  syncShopify: (id) => api.post(`/orders/${id}/sync-shopify`).then(r => r.data.data),
};

export const catalogoAPI = {
  getAll:  (params) => api.get('/catalogo', { params }).then(r => r.data),
  sync:    () => api.post('/catalogo/sync').then(r => r.data),
};

export const dashboardAPI = {
  getWins: () => api.get('/dashboard/wins').then(r => r.data.data),
  getMarketingFunnel: (period, signal) => api.get('/dashboard/marketing-funnel', {
    params: typeof period === 'object' ? period : period === 'week' ? { period } : { days: period }, signal,
  }).then(r => r.data.data),
  getPersonalOffers: (days = 30) => api.get('/dashboard/personal-offers', { params: { days } }).then(r => r.data.data),
};

export const paymentProofsAPI = {
  getChatVoucher: (messageId) => api.get(`/payment-proofs/chat/${messageId}`).then(r => r.data),
  updateChatVoucher: (messageId, data) => api.patch(`/payment-proofs/chat/${messageId}`, data).then(r => r.data.proof),
  processChatPdf: id => api.post(`/payment-proofs/chat/${id}/pdf`, null, { timeout: 60000 }).then(r => r.data.proof),
  getAll:  (status) => api.get('/payment-proofs', { params: status ? { status } : {} }).then(r => r.data.proofs),
  getAccounts: (month) => api.get('/payment-proofs/accounts', { params: month ? { month } : {} }).then(r => r.data),
  imageUrl: (id)   => `${BASE_URL}/api/payment-proofs/${id}/image`,
  update:  (id, data) => api.patch(`/payment-proofs/${id}`, data).then(r => r.data.proof),
};

export const reengagementAPI = {
  getCandidates: (forceRefresh = false) =>
    api.get(`/reengagement/candidates${forceRefresh ? '?refresh=true' : ''}`).then(r => r.data),
  getCalibration: () => api.get('/reengagement/calibration').then(r => r.data),
  calibrate:      () => api.post('/reengagement/calibrate').then(r => r.data),
  getTemplates:   () => api.get('/reengagement/templates').then(r => r.data),
  aiPickTemplate: (phone, templates) =>
    api.post('/reengagement/ai-pick-template', { phone, templates }).then(r => r.data),
  send:     (data) => api.post('/reengagement/send', data).then(r => r.data),
  sendBulk: (items) => api.post('/reengagement/send-bulk', { items }, { timeout: 600000 }).then(r => r.data),
};

export const adminAlertsAPI = {
  list:    ()   => api.get('/admin-alerts').then(r => r.data),
  flush:   ()   => api.post('/admin-alerts/flush').then(r => r.data),
  dismiss: (id) => api.delete(`/admin-alerts/${id}`).then(r => r.data),
};

export const referralsAPI = {
  program: () => api.get('/referrals/program').then(r=>r.data),
  prepare: () => api.post('/referrals/prepare').then(r=>r.data),
  reconcile: () => api.post('/referrals/reconcile').then(r=>r.data),
  approveMessages: ids => api.post('/referrals/messages/approve',{ids}).then(r=>r.data),
  previewReward: (id,orderId) => api.post('/referrals/rewards/'+id+'/preview',{order_id:orderId}).then(r=>r.data),
  redeemReward: (id,orderId,expectedTotal) => api.post('/referrals/rewards/'+id+'/redeem',{order_id:orderId,expected_total:expectedTotal}).then(r=>r.data),
  command: (message,execute=false) => api.post('/referrals/command',{message,execute}).then(r=>r.data),
  list:        (params = {}) => api.get('/referrals', { params }).then(r => r.data),
  saveSettings: data => api.put('/referrals/settings', data).then(r => r.data.settings),
  createCode: contactId => api.post('/referrals/codes', { contact_id: contactId }).then(r => r.data.code),
  setCodeActive: (id, active) => api.patch(`/referrals/codes/${id}`, { active }).then(r => r.data.code),
  createClaim: data => api.post('/referrals/claims', data).then(r => r.data.referral),
  setStatus: (id, status, note = '') => api.patch(`/referrals/${id}/status`, { status, note }).then(r => r.data.referral),
  suggestContacts: query => api.get('/contacts/suggest', { params: { q: query } }).then(r => r.data.data || []),
};

export const metaAPI = {
  status:       () => api.get('/meta/status').then(r => r.data),
  authUrl:      (purpose = 'social') => api.get('/meta/auth-url', { params: { purpose } }).then(r => r.data.url),
  assets:       () => api.get('/meta/assets').then(r => r.data),
  selectAssets: data => api.patch('/meta/assets', data).then(r => r.data),
  activateWhatsApp: data => api.post('/meta/whatsapp/activate', data).then(r => r.data),
  disconnect:   () => api.delete('/meta/connection').then(r => r.data),
  threads:      () => api.get('/meta/threads').then(r => r.data.threads),
  messages:     id => api.get(`/meta/threads/${id}/messages`).then(r => r.data.messages),
  sendMessage:  (id, text) => api.post(`/meta/threads/${id}/messages`, { text }).then(r => r.data.message),
  comments:     (unanswered = false) => api.get('/meta/comments', { params: { unanswered } }).then(r => r.data.comments),
  replyComment: (id, text) => api.post(`/meta/comments/${id}/replies`, { text }).then(r => r.data.comment),
  automation:   data => api.patch('/meta/automation', data).then(r => r.data.automation),
  purchaseSyncStatus: () => api.get('/meta/purchase-sync').then(r => r.data),
  savePurchaseSync: data => api.put('/meta/purchase-sync', data).then(r => r.data),
  runPurchaseSync: () => api.post('/meta/purchase-sync/run', {}, { timeout: 120000 }).then(r => r.data),
  adsAnalytics: params => api.get('/meta/ads/analytics', { params }).then(r => r.data),
  insights:     (params, signal) => api.get('/meta/ads/insights', { params, signal }).then(r => r.data),
  adsSetup:     () => api.get('/meta/ads/setup').then(r => r.data),
  adsDelivery:  id => api.get(`/meta/ads/campaigns/${id}/delivery`).then(r => r.data),
  pauseAdsDelivery: (id, adSetId) => api.post(`/meta/ads/campaigns/${id}/delivery/pause`, { adSetId }, { timeout: 120000 }).then(r => r.data),
  launchAdsDelivery: (id, data) => api.post(`/meta/ads/campaigns/${id}/delivery/launch`, data, { timeout: 180000 }).then(r => r.data),
  adsLocations: q => api.get('/meta/ads/locations', { params: { q } }).then(r => r.data.cities),
  createCampaign: data => api.post('/meta/ads/campaigns', data).then(r => r.data),
  createAdSet:  data => api.post('/meta/ads/adsets', data).then(r => r.data),
  campaigns:    () => api.get('/meta/ads/campaigns').then(r => r.data.campaigns),
  uploadImage:  base64 => api.post('/meta/media', { base64 }, { timeout: 60000 }).then(r => r.data),
  publish:      data => api.post('/meta/publish', data, { timeout: 45000 }).then(r => r.data),
};

export const API_BASE = BASE_URL;

export { api };
export default api;
