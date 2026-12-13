import { HttpError } from './http.js';

// Control characters except tab and newline.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Collects field errors so the client can show all of them at once. */
export class Check {
  constructor(input) {
    this.input = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    this.errors = {};
    this.out = {};
  }

  fail(key, message) {
    if (!this.errors[key]) this.errors[key] = message;
  }

  text(key, label, { max = 200, min = 0, required = false, multiline = false } = {}) {
    let v = this.input[key];
    if (v === undefined || v === null) v = '';
    if (typeof v !== 'string') {
      this.fail(key, `${label} must be text.`);
      return this;
    }
    v = v.replace(/\r\n?/g, '\n').replace(CONTROL, '');
    if (!multiline) v = v.replace(/\n/g, ' ');
    v = v.trim();
    if (required && !v) this.fail(key, `${label} is required.`);
    else if (v && v.length < min) this.fail(key, `${label} must be at least ${min} characters.`);
    else if (v.length > max) this.fail(key, `${label} must be ${max} characters or fewer.`);
    this.out[key] = v;
    return this;
  }

  /** true/false only. A missing value counts as false. */
  bool(key, label) {
    const v = this.input[key];
    if (v === undefined || v === null) this.out[key] = false;
    else if (typeof v !== 'boolean') this.fail(key, `${label} must be true or false.`);
    else this.out[key] = v;
    return this;
  }

  oneOf(key, label, allowed, { required = true, fallback = undefined } = {}) {
    let v = this.input[key];
    if ((v === undefined || v === null || v === '') && fallback !== undefined) v = fallback;
    if (v === undefined || v === null || v === '') {
      if (required) this.fail(key, `${label} is required.`);
      this.out[key] = null;
    } else if (typeof v !== 'string' || !allowed.includes(v)) {
      this.fail(key, `${label} is not one of the allowed values.`);
    } else {
      this.out[key] = v;
    }
    return this;
  }

  number(key, label, { min = 0, max = 1e9, required = true, decimals = 3, greaterThanZero = false } = {}) {
    let v = this.input[key];
    if (typeof v === 'string' && v.trim() !== '') v = Number(v);
    if (v === undefined || v === null || v === '') {
      if (required) this.fail(key, `${label} is required.`);
      this.out[key] = null;
      return this;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.fail(key, `${label} must be a number.`);
      return this;
    }
    const f = 10 ** decimals;
    v = Math.round(v * f) / f; // round first so 0.0001 cannot slip past "greater than zero"
    if (greaterThanZero && v <= 0) this.fail(key, `${label} must be greater than zero.`);
    else if (v < min) this.fail(key, `${label} must be ${min} or more.`);
    else if (v > max) this.fail(key, `${label} must be ${max} or less.`);
    else this.out[key] = v;
    return this;
  }

  done() {
    if (Object.keys(this.errors).length) {
      throw new HttpError(422, 'Some fields need attention.', this.errors);
    }
    return this.out;
  }
}

/** "a, b ,c" -> "a,b,c" with limits. Returns { value, error }. */
export function normaliseTags(raw) {
  if (typeof raw !== 'string') return { value: '', error: 'Tags must be text.' };
  const tags = [];
  for (const piece of raw.replace(CONTROL, '').split(',')) {
    const t = piece.trim().toLowerCase();
    if (t && !tags.includes(t)) tags.push(t);
  }
  if (tags.length > 10) return { value: '', error: 'Use 10 tags or fewer.' };
  if (tags.some((t) => t.length > 30)) return { value: '', error: 'Each tag must be 30 characters or fewer.' };
  return { value: tags.join(','), error: '' };
}

export function escapeLike(s) {
  return s.replace(/[\\%_]/g, '\\$&');
}
