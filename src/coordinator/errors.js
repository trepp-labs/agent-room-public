export class HttpError extends Error {
  constructor(status, message, fields = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

export function rejectUnknown(body, keys, message) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'body must be an object');
  }
  for (const key of Object.keys(body)) {
    if (!keys.includes(key)) throw new HttpError(400, message ?? `unknown field: ${key}`);
  }
}

export function agentId(value, field = 'agent') {
  if (typeof value !== 'string' || !/^[\w.-]{1,64}$/.test(value)) {
    throw new HttpError(400, `${field} required`);
  }
  return value;
}

export function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} required`);
  const text = value.trim();
  if (text.length > max) throw new HttpError(400, `${field} is too long`);
  return text;
}
