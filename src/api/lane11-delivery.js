const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function findDelivery(chat, clientId, text, fail) {
  if (clientId === undefined) return;
  if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) fail(400, 'invalid clientId');
  const user = chat.messages.find((message) => message.clientId === clientId);
  if (user && user.text !== text) fail(409, 'clientId already used for different text');
  return user;
}

export function findSavedReply(chat, userId) {
  // Hub notices have a suffix. A final transport reply can follow a linked stream placeholder.
  const hubAskId = `room:${userId}`;
  return chat.messages.find(({ meta }) => meta?.dotReply?.askId === userId || meta?.hubReply?.askId === hubAskId)
    ?? chat.messages.find((item) => item.replyTo === userId);
}
