import { comparablePhone } from './chat-channels.js';

// Campaign offers may reserve a conversation before its first message is sent.
// Keep those records in application state; only the inbox view excludes them.
export function inboxConversations(conversations = []) {
  return conversations.filter(conversation => Boolean(
    conversation.last_message_created_at
    || conversation.last_message_direction === 'inbound'
    || conversation.last_message_direction === 'outbound'
    || String(conversation.last_message || '').trim()
  ));
}

export function inboxCustomerKey(conversation) {
  const phone = String(conversation.phone_number || '').trim();
  const normalized = comparablePhone(phone);
  return /^\+?\d[\d ().-]*$/.test(phone) && /^[1-9]\d{7,14}$/.test(normalized)
    ? `phone:${normalized}`
    : `conversation:${conversation.id}`;
}

const activity = item => Date.parse(item.last_message_at || item.last_message_created_at) || 0;

export function groupInboxCustomers(conversations) {
  const customers = new Map();
  for (const conversation of conversations) {
    const key = inboxCustomerKey(conversation);
    let customer = customers.get(key);
    if (!customer) {
      customer = { latest: conversation, conversations: [], unreadCount: 0 };
      customers.set(key, customer);
    }
    customer.conversations.push(conversation);
    customer.unreadCount += Number(conversation.unread_count) || 0;
    if (activity(conversation) > activity(customer.latest)) customer.latest = conversation;
  }
  return customers;
}
