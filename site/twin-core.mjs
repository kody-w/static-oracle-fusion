import { TENANT_CONFIG, TENANT_SCHEMA } from "./tenant-schema.mjs";

const API_PREFIX = TENANT_CONFIG.apiPrefix;
const HOST = TENANT_CONFIG.tenant.url;
const MUTATION_METHODS = new Set(["POST", "PATCH", "DELETE"]);
const RETRYABLE_STATUS = new Set([429, 503]);
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UTC_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})(Z|[+-]\d{2}:\d{2})$/;
const INTEGER_PATTERN = /^(?:0|[1-9]\d*)$/;
const DECIMAL_PATTERN = /^(?:0|[1-9]\d*)\.\d+$/;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_DECIMAL_WHOLE_DIGITS = 12;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ACTIONS = TENANT_SCHEMA.actions;

export class ProcurementTwinError extends Error {
  constructor(message, code = "PROCUREMENT_TWIN_ERROR") {
    super(message);
    this.name = "ProcurementTwinError";
    this.code = code;
  }
}

export class TwinNetworkError extends ProcurementTwinError {
  constructor(message = "The injected network fault interrupted the request.") {
    super(message, "TWIN_NETWORK_ERROR");
    this.name = "TwinNetworkError";
  }
}

export class TwinTimeoutError extends ProcurementTwinError {
  constructor(message = "The injected timeout expired in virtual time.") {
    super(message, "TWIN_TIMEOUT");
    this.name = "TwinTimeoutError";
  }
}

export class TwinRetryExhaustedError extends ProcurementTwinError {
  constructor(message, cause, attempts) {
    super(message, "TWIN_RETRY_EXHAUSTED");
    this.name = "TwinRetryExhaustedError";
    this.cause = cause;
    this.attempts = attempts;
  }
}

class ApiError extends Error {
  constructor(status, code, detail) {
    super(detail);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export class TwinHeaders {
  constructor(init = {}) {
    this.values = new Map();
    if (init instanceof TwinHeaders || (typeof Headers !== "undefined" && init instanceof Headers)) {
      for (const [name, value] of init.entries()) this.set(name, value);
    } else if (Array.isArray(init)) {
      for (const pair of init) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("header pairs must have two values");
        this.append(pair[0], pair[1]);
      }
    } else if (init && typeof init === "object") {
      for (const [name, value] of Object.entries(init)) this.set(name, value);
    } else if (init != null) {
      throw new TypeError("headers must be an object, iterable header list, or Headers");
    }
  }

  set(name, value) {
    const normalized = normalizeHeaderName(name);
    this.values.set(normalized, String(value).trim());
  }

  append(name, value) {
    const normalized = normalizeHeaderName(name);
    const next = String(value).trim();
    this.values.set(normalized, this.values.has(normalized) ? `${this.values.get(normalized)}, ${next}` : next);
  }

  get(name) {
    return this.values.get(normalizeHeaderName(name)) ?? null;
  }

  has(name) {
    return this.values.has(normalizeHeaderName(name));
  }

  entries() {
    return [...this.values.entries()].sort(([left], [right]) => compareText(left, right))[Symbol.iterator]();
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  toObject() {
    return Object.fromEntries(this.entries());
  }
}

export class TwinResponse {
  constructor(bodyText = "", options = {}) {
    this._bodyText = String(bodyText);
    this.status = options.status ?? 200;
    this.statusText = options.statusText ?? statusText(this.status);
    this.headers = new TwinHeaders(options.headers || {});
    this.url = options.url || "";
    this.type = "basic";
    this.redirected = false;
    this.bodyUsed = false;
    this._malformed = Boolean(options.malformed);
  }

  get ok() {
    return this.status >= 200 && this.status < 300;
  }

  async text() {
    if (this.bodyUsed) throw new TypeError("response body has already been consumed");
    this.bodyUsed = true;
    return this._bodyText;
  }

  async json() {
    const text = await this.text();
    return JSON.parse(text);
  }

  clone() {
    if (this.bodyUsed) throw new TypeError("cannot clone a consumed response");
    return new TwinResponse(this._bodyText, {
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      url: this.url,
      malformed: this._malformed,
    });
  }
}

function normalizeHeaderName(name) {
  const value = String(name).toLowerCase();
  if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(value)) throw new TypeError(`invalid header name: ${name}`);
  return value;
}

function statusText(status) {
  return {
    200: "OK",
    201: "Created",
    204: "No Content",
    400: "Bad Request",
    404: "Not Found",
    405: "Method Not Allowed",
    409: "Conflict",
    412: "Precondition Failed",
    415: "Unsupported Media Type",
    428: "Precondition Required",
    429: "Too Many Requests",
    500: "Internal Server Error",
    503: "Service Unavailable",
  }[status] || "";
}

function assertJsonValue(value, path = "$", seen = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains a non-finite number`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new TypeError(`${path} contains an unsafe integer`);
    return;
  }
  if (typeof value !== "object") throw new TypeError(`${path} contains unsupported ${typeof value}`);
  if (seen.has(value)) throw new TypeError(`${path} contains a recursive value`);
  const prototype = Object.getPrototypeOf(value);
  if ((Array.isArray(value) && prototype !== Array.prototype)
    || (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)) {
    throw new TypeError(`${path} contains a non-JSON object`);
  }
  if (Object.getOwnPropertySymbols(value).length) throw new TypeError(`${path} contains symbol keys`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) throw new TypeError(`${path} contains a sparse array or extra array properties`);
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !("value" in descriptor)) throw new TypeError(`${path}[${key}] is not a plain data property`);
    }
  } else {
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable || !("value" in descriptor)) throw new TypeError(`${path}.${key} is not a plain enumerable data property`);
    }
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${path}[${index}]`, seen));
  } else {
    for (const [key, item] of Object.entries(value)) assertJsonValue(item, `${path}.${key}`, seen);
  }
  seen.delete(value);
}

function clone(value) {
  assertJsonValue(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => clone(item));
  const result = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  for (const [key, item] of Object.entries(value)) Object.defineProperty(result, key, {
    value: clone(item),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return result;
}

function canonicalValue(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON contains a non-finite number");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalValue(item)).join(",")}]`;
  return `{${Object.keys(value).sort(compareText).map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(",")}}`;
}

export function canonicalStringify(value) {
  assertJsonValue(value);
  return canonicalValue(value);
}

function compareText(left, right) {
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function utf8(value) {
  return new TextEncoder().encode(String(value));
}

function rotateRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

export function sha256(value) {
  const bytes = utf8(value);
  const bitLength = bytes.length * 8;
  const totalLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const data = new DataView(padded.buffer);
  data.setUint32(totalLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  data.setUint32(totalLength - 4, bitLength >>> 0, false);
  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < totalLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = data.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const a = words[index - 15];
      const b = words[index - 2];
      const s0 = rotateRight(a, 7) ^ rotateRight(a, 18) ^ (a >>> 3);
      const s1 = rotateRight(b, 17) ^ rotateRight(b, 19) ^ (b >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const first = (h + s1 + choice + constants[index] + words[index]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const second = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + first) >>> 0;
      d = c; c = b; b = a; a = (first + second) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0; state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0; state[7] = (state[7] + h) >>> 0;
  }
  return state.map((item) => item.toString(16).padStart(8, "0")).join("");
}

function sha1Bytes(bytes) {
  const bitLength = bytes.length * 8;
  const totalLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(totalLength - 4, bitLength >>> 0, false);
  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const words = new Uint32Array(80);
  for (let offset = 0; offset < totalLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 80; index += 1) {
      const value = words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16];
      words[index] = (value << 1) | (value >>> 31);
    }
    let [a, b, c, d, e] = state;
    for (let index = 0; index < 80; index += 1) {
      let f;
      let k;
      if (index < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (index < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (index < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const rotated = (a << 5) | (a >>> 27);
      const next = (rotated + f + e + k + words[index]) >>> 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = next;
    }
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
  }
  const output = new Uint8Array(20);
  const outputView = new DataView(output.buffer);
  state.forEach((item, index) => outputView.setUint32(index * 4, item, false));
  return output;
}

function uuidBytes(value) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new TypeError("namespace must be a UUID");
  const compact = value.replaceAll("-", "");
  return Uint8Array.from({ length: 16 }, (_, index) => Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16));
}

export function uuidv5(namespace, name) {
  const namespaceBytes = uuidBytes(namespace);
  const nameBytes = utf8(name);
  const input = new Uint8Array(namespaceBytes.length + nameBytes.length);
  input.set(namespaceBytes);
  input.set(nameBytes, namespaceBytes.length);
  const bytes = sha1Bytes(input).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((item) => item.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function parseJsonStrict(text) {
  if (typeof text !== "string") throw new TypeError("JSON body must be text");
  let index = 0;
  const fail = (message) => { throw new SyntaxError(`${message} at character ${index}`); };
  const whitespace = () => { while (/\s/.test(text[index] || "")) index += 1; };
  const parseString = () => {
    if (text[index] !== '"') fail("expected string");
    const start = index;
    index += 1;
    let escaped = false;
    while (index < text.length) {
      const character = text[index];
      if (!escaped && character === '"') {
        index += 1;
        try { return JSON.parse(text.slice(start, index)); } catch { fail("invalid JSON string"); }
      }
      if (!escaped && character < " ") fail("control character in string");
      if (!escaped && character === "\\") escaped = true;
      else escaped = false;
      index += 1;
    }
    fail("unterminated string");
  };
  const parseValue = () => {
    whitespace();
    const character = text[index];
    if (character === '"') return parseString();
    if (character === "{") {
      index += 1;
      const result = Object.create(null);
      const keys = new Set();
      whitespace();
      if (text[index] === "}") { index += 1; return result; }
      while (index < text.length) {
        whitespace();
        const key = parseString();
        if (keys.has(key)) fail(`duplicate object key ${JSON.stringify(key)}`);
        keys.add(key);
        whitespace();
        if (text[index] !== ":") fail("expected colon");
        index += 1;
        Object.defineProperty(result, key, { value: parseValue(), enumerable: true, writable: true, configurable: true });
        whitespace();
        if (text[index] === "}") { index += 1; return result; }
        if (text[index] !== ",") fail("expected comma");
        index += 1;
      }
      fail("unterminated object");
    }
    if (character === "[") {
      index += 1;
      const result = [];
      whitespace();
      if (text[index] === "]") { index += 1; return result; }
      while (index < text.length) {
        result.push(parseValue());
        whitespace();
        if (text[index] === "]") { index += 1; return result; }
        if (text[index] !== ",") fail("expected comma");
        index += 1;
      }
      fail("unterminated array");
    }
    for (const [literal, value] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(literal, index)) { index += literal.length; return value; }
    }
    const match = text.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (match) {
      index += match[0].length;
      const value = Number(match[0]);
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) fail("unsafe JSON number");
      return value;
    }
    fail("invalid JSON value");
  };
  const value = parseValue();
  whitespace();
  if (index !== text.length) fail("trailing content");
  assertJsonValue(value);
  return value;
}

function parseDate(value, path) {
  const match = typeof value === "string" ? value.match(UTC_PATTERN) : null;
  if (!match) throw new ApiError(400, "FND-REST-VALIDATION", `${path} must include an explicit offset and milliseconds.`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, millisecondText, zone] = match;
  const [year, month, day, hour, minute, second, millisecond] = [
    yearText, monthText, dayText, hourText, minuteText, secondText, millisecondText,
  ].map(Number);
  const localMilliseconds = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const local = new Date(localMilliseconds);
  const calendarMatches = local.getUTCFullYear() === year
    && local.getUTCMonth() === month - 1
    && local.getUTCDate() === day
    && local.getUTCHours() === hour
    && local.getUTCMinutes() === minute
    && local.getUTCSeconds() === second
    && local.getUTCMilliseconds() === millisecond;
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone[0] === "+" ? 1 : -1;
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) {
      throw new ApiError(400, "FND-REST-VALIDATION", `${path} has an invalid UTC offset.`);
    }
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  const milliseconds = localMilliseconds - offsetMinutes * 60_000;
  if (!calendarMatches || !Number.isFinite(milliseconds) || Math.abs(milliseconds) > MAX_DATE_MS) throw new ApiError(400, "FND-REST-VALIDATION", `${path} is not a valid calendar datetime.`);
  return new Date(milliseconds).toISOString();
}

function iso(milliseconds) {
  return new Date(milliseconds).toISOString();
}

function advancedClock(milliseconds, delta) {
  const result = milliseconds + delta;
  if (!Number.isSafeInteger(result) || Math.abs(result) > MAX_DATE_MS) throw new TypeError("virtual clock advance exceeds the supported UTC range");
  return result;
}

function decimalParts(value, scale, path = "decimal") {
  if (typeof value !== "string") throw new ApiError(400, "FND-REST-VALIDATION", `${path} must be a nonnegative decimal string.`);
  if (value.length > MAX_DECIMAL_WHOLE_DIGITS + scale + 1) throw new ApiError(400, "FND-REST-VALIDATION", `${path} exceeds the maximum decimal length.`);
  if (!DECIMAL_PATTERN.test(value)) throw new ApiError(400, "FND-REST-VALIDATION", `${path} must be a nonnegative decimal string.`);
  const [whole, fraction] = value.split(".");
  if (whole.length > MAX_DECIMAL_WHOLE_DIGITS) throw new ApiError(400, "FND-REST-VALIDATION", `${path} may contain at most ${MAX_DECIMAL_WHOLE_DIGITS} whole-number digits.`);
  if (fraction.length !== scale) throw new ApiError(400, "FND-REST-VALIDATION", `${path} must have exactly ${scale} decimal places.`);
  return BigInt(whole) * (10n ** BigInt(scale)) + BigInt(fraction);
}

function scaledDecimal(value, scale) {
  const divisor = 10n ** BigInt(scale);
  return `${value / divisor}.${(value % divisor).toString().padStart(scale, "0")}`;
}

function safeInteger(value, path) {
  if (value < 0n || value > MAX_SAFE_BIGINT) throw new ApiError(400, "FND-REST-VALIDATION", `${path} exceeds the safe monetary range.`);
  return Number(value);
}

function amountMinor(quantityText, priceText, path = "line amount") {
  const quantityMilli = decimalParts(quantityText, 3, `${path}.Quantity`);
  const priceMinor = decimalParts(priceText, 2, `${path}.UnitPrice`);
  return safeInteger((quantityMilli * priceMinor + 500n) / 1000n, path);
}

function addMinor(left, right, path) {
  return safeInteger(BigInt(left) + BigInt(right), path);
}

function requirePlainObject(value, path = "body") {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "FND-REST-VALIDATION", `${path} must be a JSON object.`);
  assertJsonValue(value, path);
  return value;
}

function requireRequestInit(value) {
  const prototype = value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || (prototype !== Object.prototype && prototype !== null)) {
    throw new TypeError("init must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length) throw new TypeError("init contains symbol keys");
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !("value" in descriptor)) throw new TypeError(`init.${key} must be a plain enumerable data property`);
  }
  return value;
}

function requireExactKeys(value, allowed, required = [], path = "body") {
  requirePlainObject(value, path);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) if (!allowedSet.has(key)) throw new ApiError(400, "FND-REST-VALIDATION", `${path}.${key} is not supported.`);
  for (const key of required) if (!(key in value)) throw new ApiError(400, "FND-REST-VALIDATION", `${path}.${key} is required.`);
}

function requireText(value, path, maximum = 500) {
  if (typeof value !== "string" || value !== value.trim() || value.length === 0 || value.length > maximum) {
    throw new ApiError(400, "FND-REST-VALIDATION", `${path} must be a non-empty trimmed string of at most ${maximum} characters.`);
  }
  return value;
}

function requireId(value, path) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new ApiError(400, "FND-REST-VALIDATION", `${path} must be a UUIDv5 identifier.`);
  return value;
}

function oracleError(status, code, detail, requestId, url = "") {
  return jsonResponse({
    title: statusText(status),
    status: String(status),
    detail,
    "o:errorCode": code,
  }, status, {
    "x-request-id": requestId,
    "cache-control": "no-store",
  }, url);
}

function jsonResponse(value, status = 200, headers = {}, url = "") {
  const body = status === 204 ? "" : canonicalStringify(value);
  return new TwinResponse(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
    url,
  });
}

function responseSnapshot(response) {
  return {
    status: response.status,
    headers: response.headers.toObject(),
    bodyText: response._bodyText,
    malformed: response._malformed,
    url: response.url,
  };
}

function responseFromSnapshot(snapshot) {
  return new TwinResponse(snapshot.bodyText, {
    status: snapshot.status,
    headers: snapshot.headers,
    malformed: snapshot.malformed,
    url: snapshot.url,
  });
}

function normalizeRetry(value = {}) {
  requirePlainObject(value, "retry");
  const allowed = new Set(["maxAttempts", "baseDelayMs", "maxDelayMs"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new TypeError(`retry.${key} is not supported`);
  const result = {
    maxAttempts: value.maxAttempts ?? 1,
    baseDelayMs: value.baseDelayMs ?? 250,
    maxDelayMs: value.maxDelayMs ?? 5_000,
  };
  for (const [name, number] of Object.entries(result)) {
    if (!Number.isSafeInteger(number) || number < (name === "maxAttempts" ? 1 : 0)) throw new TypeError(`retry.${name} is invalid`);
  }
  if (result.maxAttempts > 20) throw new TypeError("retry.maxAttempts may not exceed 20");
  if (result.maxDelayMs < result.baseDelayMs) throw new TypeError("retry.maxDelayMs must be at least baseDelayMs");
  return result;
}

function validateSeed(seed) {
  assertJsonValue(seed, "seed");
  requirePlainObject(seed, "seed");
  const required = ["seedVersion", "profile", "epoch", "namespace", "tenant", "apiVersion", "resources", "counters"];
  for (const key of required) if (!(key in seed)) throw new TypeError(`seed.${key} is required`);
  if (seed.profile !== "oracle-fusion-procurement-public-docs-subset" || seed.apiVersion !== TENANT_CONFIG.apiVersion) throw new TypeError("seed compatibility profile does not match this runtime");
  parseDate(seed.epoch, "seed.epoch");
  uuidBytes(seed.namespace);
  if (seed.tenant.url !== HOST || seed.tenant.name !== "Meridian Grove Manufacturing") throw new TypeError("seed tenant identity does not match this runtime");
  if (Object.getPrototypeOf(seed.resources) !== Object.prototype && Object.getPrototypeOf(seed.resources) !== null) throw new TypeError("seed.resources must be a plain object");
  const declared = Object.keys(TENANT_SCHEMA.resources).sort(compareText);
  if (canonicalStringify(Object.keys(seed.resources).sort(compareText)) !== canonicalStringify(declared)) throw new TypeError("seed resources do not match the canonical schema");
  for (const resource of declared) {
    if (!Array.isArray(seed.resources[resource])) throw new TypeError(`seed.resources.${resource} must be an array`);
    const definition = TENANT_SCHEMA.resources[resource];
    const ids = new Set();
    for (const [index, record] of seed.resources[resource].entries()) {
      requirePlainObject(record, `seed.resources.${resource}[${index}]`);
      if (canonicalStringify(Object.keys(record).sort(compareText)) !== canonicalStringify(Object.keys(definition.fields).sort(compareText))) {
        throw new TypeError(`seed.resources.${resource}[${index}] fields do not match the schema`);
      }
      if (ids.has(record[definition.key])) throw new TypeError(`seed resource ${resource} contains a duplicate key`);
      ids.add(record[definition.key]);
      for (const [name, fieldDefinition] of Object.entries(definition.fields)) validateTypedValue(record[name], fieldDefinition, `seed.${resource}.${name}`, TypeError);
    }
  }
}

function validateTypedValue(value, definition, path, ErrorType = ApiError) {
  const fail = (detail) => {
    if (ErrorType === ApiError) throw new ApiError(400, "FND-REST-VALIDATION", detail);
    throw new ErrorType(detail);
  };
  if (value === null) {
    if (definition.nullable) return;
    fail(`${path} may not be null`);
  }
  if (definition.type === "string" && typeof value !== "string") fail(`${path} must be a string`);
  if (definition.type === "id" && (typeof value !== "string" || !ID_PATTERN.test(value))) fail(`${path} must be a UUIDv5 identifier`);
  if (definition.type === "datetime") {
    try { parseDate(value, path); } catch (error) { fail(error.detail || error.message); }
  }
  if (definition.type === "decimal") {
    try { decimalParts(value, definition.scale, path); } catch (error) { fail(error.detail || error.message); }
  }
  if (definition.type === "integer" && (!Number.isSafeInteger(value))) fail(`${path} must be a safe integer`);
  if (definition.type === "boolean" && typeof value !== "boolean") fail(`${path} must be a boolean`);
  if (definition.values && !definition.values.includes(value)) fail(`${path} is not a declared value`);
}

function initializeRevisions(resources) {
  return Object.fromEntries(Object.entries(resources).map(([resource, records]) => [
    resource,
    Object.fromEntries(records.map((record) => [record[TENANT_SCHEMA.resources[resource].key], 1])),
  ]));
}

function sortedResources(resources) {
  return Object.fromEntries(Object.entries(resources).sort(([left], [right]) => compareText(left, right)).map(([resource, records]) => {
    const key = TENANT_SCHEMA.resources[resource].key;
    return [resource, [...records].sort((left, right) => compareText(left[key], right[key])).map((item) => clone(item))];
  }));
}

function findRecord(state, resource, identifier) {
  const key = TENANT_SCHEMA.resources[resource].key;
  return state.resources[resource].find((item) => item[key] === identifier) || null;
}

function indexRecords(state, resource, field) {
  const result = new Map();
  for (const record of state.resources[resource]) {
    const value = record[field];
    if (!result.has(value)) result.set(value, []);
    result.get(value).push(record);
  }
  return result;
}

function parseRoute(url) {
  if (url.hash) throw new ApiError(400, "FND-REST-URI", "Fragments are not supported.");
  if (!url.pathname.startsWith(`${API_PREFIX}/`)) throw new ApiError(404, "FND-REST-RESOURCE", `The path is outside ${API_PREFIX}/.`);
  if (url.pathname.endsWith(".json")) throw new ApiError(400, "FND-REST-URI", "Runtime routes are extensionless; .json is only for static snapshots.");
  const tail = url.pathname.slice(API_PREFIX.length + 1);
  if (!tail || tail.endsWith("/") || tail.includes("//")) throw new ApiError(400, "FND-REST-URI", "The resource path is malformed.");
  let segments;
  try {
    segments = tail.split("/").map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (!decoded || decoded.includes("/") || decoded.includes("\\") || decoded === "." || decoded === "..") throw new Error();
      return decoded;
    });
  } catch {
    throw new ApiError(400, "FND-REST-URI", "The resource path contains an invalid encoded segment.");
  }
  const topResource = segments[0];
  if (!(topResource in TENANT_SCHEMA.resources)) throw new ApiError(404, "FND-REST-RESOURCE", `Unknown resource ${topResource}.`);
  let resource = topResource;
  let identifier = null;
  let cursor = 1;
  const ancestors = [];
  if (cursor < segments.length && segments[cursor] !== "action") {
    identifier = requireId(segments[cursor], "path identifier");
    cursor += 1;
  }
  if (cursor < segments.length && segments[cursor] === "action") {
    if (!identifier || cursor + 2 !== segments.length) throw new ApiError(400, "FND-REST-URI", "An action must be bound to one record.");
    return { topResource, resource, identifier, ancestors, action: segments[cursor + 1], collection: false };
  }
  while (cursor < segments.length) {
    if (!identifier || segments[cursor] !== "child" || cursor + 1 >= segments.length) throw new ApiError(400, "FND-REST-URI", "The child resource path is malformed.");
    const relationName = segments[cursor + 1];
    const expansion = TENANT_SCHEMA.resources[resource].expansions[relationName];
    if (!expansion) throw new ApiError(404, "FND-REST-RESOURCE", `Unknown child resource ${relationName}.`);
    ancestors.push({ resource, identifier, relationName, expansion });
    resource = expansion.resource;
    identifier = null;
    cursor += 2;
    if (cursor < segments.length) {
      identifier = requireId(segments[cursor], "child identifier");
      cursor += 1;
    }
  }
  return { topResource, resource, identifier, ancestors, action: null, collection: identifier === null };
}

function ensureRouteLineage(state, route) {
  for (const [index, ancestor] of route.ancestors.entries()) {
    const parent = findRecord(state, ancestor.resource, ancestor.identifier);
    if (!parent) throw new ApiError(404, "FND-REST-RESOURCE", `The ${ancestor.resource} record was not found.`);
    if (index > 0) {
      const previous = route.ancestors[index - 1];
      if (parent[previous.expansion.foreignKey] !== previous.identifier) {
        throw new ApiError(404, "FND-REST-RESOURCE", `The ${ancestor.resource} child record was not found.`);
      }
    }
  }
  if (!route.ancestors.length) return;
  const last = route.ancestors.at(-1);
  if (route.identifier) {
    const child = findRecord(state, route.resource, route.identifier);
    if (!child || child[last.expansion.foreignKey] !== last.identifier) throw new ApiError(404, "FND-REST-RESOURCE", `The ${route.resource} child record was not found.`);
  }
}

function recordsForRoute(state, route) {
  if (!route.ancestors.length) return state.resources[route.resource];
  const last = route.ancestors.at(-1);
  return state.resources[route.resource].filter((record) => record[last.expansion.foreignKey] === last.identifier);
}

function parseQuery(searchParams, resource) {
  const supported = new Set(TENANT_SCHEMA.query.parameters);
  const values = Object.create(null);
  for (const [name, value] of searchParams.entries()) {
    if (!supported.has(name)) throw new ApiError(400, "FND-REST-QUERY", `Unknown query parameter ${name}.`);
    if (name in values) throw new ApiError(400, "FND-REST-QUERY", `Duplicate query parameter ${name}.`);
    values[name] = value;
  }
  const definition = TENANT_SCHEMA.resources[resource];
  const result = {
    fields: null,
    expand: [],
    onlyData: false,
    limit: TENANT_SCHEMA.query.defaultLimit,
    offset: 0,
    orderBy: [],
    q: null,
    finder: null,
    linkParameters: [...searchParams.entries()],
  };
  if ("fields" in values) {
    if (!values.fields) throw new ApiError(400, "FND-REST-QUERY", "fields may not be empty.");
    result.fields = values.fields.split(",");
    if (result.fields.some((name) => !name || !(name in definition.fields)) || new Set(result.fields).size !== result.fields.length) {
      throw new ApiError(400, "FND-REST-QUERY", "fields contains an unknown, empty, or duplicate field.");
    }
  }
  if ("expand" in values) {
    if (!values.expand) throw new ApiError(400, "FND-REST-QUERY", "expand may not be empty.");
    result.expand = values.expand.split(",");
    if (result.expand.some((name) => !name || name.includes("/") || !(name in definition.expansions)) || new Set(result.expand).size !== result.expand.length) {
      throw new ApiError(400, "FND-REST-QUERY", "expand supports only unique declared one-level relationships.");
    }
  }
  if ("onlyData" in values) {
    if (!["true", "false"].includes(values.onlyData)) throw new ApiError(400, "FND-REST-QUERY", "onlyData must be true or false.");
    result.onlyData = values.onlyData === "true";
  }
  for (const name of ["limit", "offset"]) {
    if (name in values) {
      if (!INTEGER_PATTERN.test(values[name])) throw new ApiError(400, "FND-REST-QUERY", `${name} must be a canonical nonnegative integer.`);
      result[name] = Number(values[name]);
      if (!Number.isSafeInteger(result[name])) throw new ApiError(400, "FND-REST-QUERY", `${name} exceeds the safe integer range.`);
    }
  }
  if (result.limit < 1 || result.limit > TENANT_SCHEMA.query.maximumLimit) throw new ApiError(400, "FND-REST-QUERY", `limit must be from 1 through ${TENANT_SCHEMA.query.maximumLimit}.`);
  if ("orderBy" in values) {
    if (!values.orderBy) throw new ApiError(400, "FND-REST-QUERY", "orderBy may not be empty.");
    const seen = new Set();
    result.orderBy = values.orderBy.split(",").map((term) => {
      const match = term.match(/^([A-Za-z][A-Za-z0-9]*):(asc|desc)$/);
      if (!match || !(match[1] in definition.fields) || seen.has(match[1])) throw new ApiError(400, "FND-REST-QUERY", "orderBy must use unique Field:asc or Field:desc terms.");
      if (definition.fields[match[1]].type === "boolean") throw new ApiError(400, "FND-REST-QUERY", "boolean fields are not orderable.");
      seen.add(match[1]);
      return { field: match[1], direction: match[2] };
    });
  }
  if ("q" in values) result.q = parseQ(values.q, definition);
  if ("finder" in values) result.finder = parseFinder(values.finder, definition);
  return result;
}

function parseQ(source, definition) {
  if (!source) throw new ApiError(400, "FND-REST-QUERY", "q may not be empty.");
  if (/[()]/.test(source)) throw new ApiError(400, "FND-REST-QUERY", "q parentheses are not supported.");
  let index = 0;
  const conditions = [];
  const conjunctions = [];
  while (index < source.length) {
    const remaining = source.slice(index);
    const prefix = remaining.match(/^([A-Za-z][A-Za-z0-9]*)\s*(<=|>=|!=|=|<|>)\s*/);
    if (!prefix) throw new ApiError(400, "FND-REST-QUERY", `Malformed q expression near ${remaining.slice(0, 24)}.`);
    const fieldName = prefix[1];
    if (!(fieldName in definition.fields)) throw new ApiError(400, "FND-REST-QUERY", `q references unknown field ${fieldName}.`);
    index += prefix[0].length;
    let literal;
    if (source[index] === "'") {
      index += 1;
      let value = "";
      let closed = false;
      while (index < source.length) {
        if (source[index] === "'") {
          if (source[index + 1] === "'") { value += "'"; index += 2; continue; }
          index += 1; closed = true; break;
        }
        value += source[index];
        index += 1;
      }
      if (!closed) throw new ApiError(400, "FND-REST-QUERY", "q contains an unterminated quoted literal.");
      literal = { quoted: true, value };
    } else {
      const match = source.slice(index).match(/^[^\s]+/);
      if (!match) throw new ApiError(400, "FND-REST-QUERY", "q is missing a comparison literal.");
      literal = { quoted: false, value: match[0] };
      index += match[0].length;
    }
    const typedValue = typedQueryLiteral(literal, definition.fields[fieldName], fieldName);
    if ((typedValue === null || ["boolean", "id"].includes(definition.fields[fieldName].type)) && !["=", "!="].includes(prefix[2])) {
      throw new ApiError(400, "FND-REST-QUERY", `${fieldName} supports only = and != comparisons.`);
    }
    conditions.push({ field: fieldName, operator: prefix[2], value: typedValue });
    if (index === source.length) break;
    const conjunction = source.slice(index).match(/^\s+(AND|OR)\s+/);
    if (!conjunction) throw new ApiError(400, "FND-REST-QUERY", "q comparisons must be joined by uppercase AND or OR.");
    conjunctions.push(conjunction[1]);
    index += conjunction[0].length;
  }
  if (conditions.length !== conjunctions.length + 1) throw new ApiError(400, "FND-REST-QUERY", "q expression is incomplete.");
  return { conditions, conjunctions };
}

function typedQueryLiteral(literal, definition, fieldName) {
  if (!literal.quoted && literal.value === "null") {
    if (!definition.nullable) throw new ApiError(400, "FND-REST-QUERY", `${fieldName} is not nullable.`);
    return null;
  }
  if (["string", "id", "datetime"].includes(definition.type)) {
    if (!literal.quoted) throw new ApiError(400, "FND-REST-QUERY", `${fieldName} requires a quoted literal.`);
    if (definition.type === "id") requireId(literal.value, `q.${fieldName}`);
    if (definition.type === "datetime") parseDate(literal.value, `q.${fieldName}`);
    return literal.value;
  }
  if (literal.quoted) throw new ApiError(400, "FND-REST-QUERY", `${fieldName} requires an unquoted typed literal.`);
  if (definition.type === "boolean") {
    if (!["true", "false"].includes(literal.value)) throw new ApiError(400, "FND-REST-QUERY", `${fieldName} requires true or false.`);
    return literal.value === "true";
  }
  if (definition.type === "integer") {
    if (!/^-?(?:0|[1-9]\d*)$/.test(literal.value) || !Number.isSafeInteger(Number(literal.value))) throw new ApiError(400, "FND-REST-QUERY", `${fieldName} requires a safe integer.`);
    return Number(literal.value);
  }
  decimalParts(literal.value, definition.scale, `q.${fieldName}`);
  return literal.value;
}

function parseFinder(source, definition) {
  if (!source) throw new ApiError(400, "FND-REST-QUERY", "finder may not be empty.");
  const [name, ...tail] = source.split(";");
  if (!(name in definition.finders)) throw new ApiError(400, "FND-REST-QUERY", `Unknown finder ${name}.`);
  if (tail.length > 1) throw new ApiError(400, "FND-REST-QUERY", "finder contains too many semicolons.");
  const parameters = Object.create(null);
  if (tail.length === 1 && tail[0]) {
    for (const assignment of tail[0].split(",")) {
      const match = assignment.match(/^([A-Za-z][A-Za-z0-9]*)=(.+)$/);
      if (!match || match[1] in parameters) throw new ApiError(400, "FND-REST-QUERY", "finder parameters are malformed or duplicated.");
      parameters[match[1]] = match[2];
    }
  }
  const required = definition.finders[name];
  if (canonicalStringify(Object.keys(parameters).sort(compareText)) !== canonicalStringify([...required].sort(compareText))) {
    throw new ApiError(400, "FND-REST-QUERY", `finder ${name} requires exactly: ${required.join(", ") || "no parameters"}.`);
  }
  for (const fieldName of required) {
    const fieldDefinition = definition.fields[fieldName];
    const quoted = ["string", "id", "datetime"].includes(fieldDefinition.type);
    parameters[fieldName] = typedQueryLiteral({ quoted, value: parameters[fieldName] }, fieldDefinition, fieldName);
  }
  return { name, parameters };
}

function compareTyped(left, right, definition) {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  if (definition.type === "decimal") {
    const a = decimalParts(left, definition.scale);
    const b = decimalParts(right, definition.scale);
    return a < b ? -1 : 1;
  }
  if (definition.type === "datetime") {
    const a = Date.parse(left);
    const b = Date.parse(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (definition.type === "integer" || definition.type === "boolean") return left < right ? -1 : 1;
  return compareText(left, right);
}

function matchesQ(record, parsed, definition) {
  if (!parsed) return true;
  const evaluations = parsed.conditions.map((condition) => {
    const comparison = compareTyped(record[condition.field], condition.value, definition.fields[condition.field]);
    return {
      "=": comparison === 0,
      "!=": comparison !== 0,
      "<": comparison < 0,
      "<=": comparison <= 0,
      ">": comparison > 0,
      ">=": comparison >= 0,
    }[condition.operator];
  });
  let current = evaluations[0];
  const groups = [];
  parsed.conjunctions.forEach((operator, index) => {
    if (operator === "AND") current = current && evaluations[index + 1];
    else { groups.push(current); current = evaluations[index + 1]; }
  });
  groups.push(current);
  return groups.some(Boolean);
}

function matchesFinder(record, finder, resource, state) {
  if (!finder) return true;
  const { name, parameters } = finder;
  if (name === "PendingForAssignee") return record.Status === "Assigned" && record.AssigneeId === parameters.AssigneeId;
  if (Object.keys(parameters).length) return Object.entries(parameters).every(([field, value]) => record[field] === value);
  if (name === "ActiveSuppliers") return record.Status === "Active";
  if (name === "ActiveAgents") return record.ActiveFlag;
  if (name === "PendingApproval") return record.Status === "Pending Approval";
  if (name === "ApprovedWithOpenQuantity") {
    return record.Status === "Approved" && state.resources.requisitionLines.some((line) => line.RequisitionHeaderId === record.RequisitionHeaderId && decimalParts(line.OpenQuantity, 3) > 0n);
  }
  if (name === "OpenOrders") return record.Status === "Open";
  if (name === "ReceiptsDue") return record.Status === "Open" && decimalParts(record.OpenQuantity, 3) > 0n;
  if (name === "OpenReceiptRequests") return record.Status === "Open";
  if (name === "RecentReceipts") return Date.parse(record.ReceiptDate) >= state.clockMs - 30 * 86_400_000;
  if (name === "UnmatchedInvoices") return ["Unvalidated", "On Hold"].includes(record.Status);
  return true;
}

function canonicalLink(path, name, kind) {
  return [{ rel: "self", href: `${HOST}${path}`, name, kind }];
}

function routePath(route) {
  let path = `${API_PREFIX}/${route.topResource}`;
  if (route.ancestors.length) {
    for (const ancestor of route.ancestors) path += `/${ancestor.identifier}/child/${ancestor.relationName}`;
  }
  if (route.identifier) path += `/${route.identifier}`;
  return path;
}

function projectRecord(state, resource, record, query, path) {
  const result = Object.create(null);
  const fieldNames = query.fields || Object.keys(TENANT_SCHEMA.resources[resource].fields);
  for (const name of fieldNames) result[name] = clone(record[name]);
  for (const relationName of query.expand) {
    const expansion = TENANT_SCHEMA.resources[resource].expansions[relationName];
    const key = TENANT_SCHEMA.resources[resource].key;
    const children = state.resources[expansion.resource].filter((item) => item[expansion.foreignKey] === record[key]);
    result[relationName] = envelope(state, expansion.resource, children, {
      ...query,
      fields: null,
      expand: [],
      offset: 0,
      limit: Math.max(1, Math.min(500, children.length || 1)),
      orderBy: [],
      q: null,
      finder: null,
      linkParameters: [],
    }, `${path}/${record[key]}/child/${relationName}`);
  }
  if (!query.onlyData) result.links = canonicalLink(`${path}/${record[TENANT_SCHEMA.resources[resource].key]}`, resource, "item");
  return result;
}

function envelope(state, resource, records, query, path) {
  const definition = TENANT_SCHEMA.resources[resource];
  let filtered = records.filter((record) => matchesQ(record, query.q, definition) && matchesFinder(record, query.finder, resource, state));
  const order = [...query.orderBy, { field: definition.key, direction: "asc", tie: true }];
  filtered = [...filtered].sort((left, right) => {
    for (const term of order) {
      const comparison = compareTyped(left[term.field], right[term.field], definition.fields[term.field]);
      if (comparison) return term.direction === "desc" ? -comparison : comparison;
    }
    return 0;
  });
  const page = filtered.slice(query.offset, query.offset + query.limit);
  const result = {
    items: page.map((record) => projectRecord(state, resource, record, query, path)),
    count: page.length,
    hasMore: query.offset + page.length < filtered.length,
    limit: query.limit,
    offset: query.offset,
  };
  if (!query.onlyData) {
    const linkedUrl = (offset = null) => {
      const parameters = new URLSearchParams(query.linkParameters || []);
      if (offset !== null) {
        parameters.set("limit", String(query.limit));
        parameters.set("offset", String(offset));
      }
      const suffix = parameters.toString();
      return `${HOST}${path}${suffix ? `?${suffix}` : ""}`;
    };
    result.links = [{ rel: "self", href: linkedUrl(), name: resource, kind: "collection" }];
    if (result.hasMore) result.links.push({ rel: "next", href: linkedUrl(query.offset + page.length), name: resource, kind: "collection" });
    if (query.offset > 0) result.links.push({ rel: "prev", href: linkedUrl(Math.max(0, query.offset - query.limit)), name: resource, kind: "collection" });
  }
  return result;
}

function normalizeFaultPlan(plan) {
  if (!Array.isArray(plan)) throw new TypeError("fault plan must be an array");
  return plan.map((fault, index) => {
    requirePlainObject(fault, `faultPlan[${index}]`);
    const allowed = new Set(["type", "times", "status", "delayMs", "retryAfterMs", "match"]);
    for (const key of Object.keys(fault)) if (!allowed.has(key)) throw new TypeError(`faultPlan[${index}].${key} is not supported`);
    const type = fault.type;
    if (!["network", "timeout", "malformed", "429", "503", "delay", "post-commit-loss"].includes(type)) throw new TypeError(`faultPlan[${index}].type is not supported`);
    const times = fault.times ?? 1;
    if (!Number.isSafeInteger(times) || times < 1 || times > 100) throw new TypeError(`faultPlan[${index}].times is invalid`);
    const delayMs = fault.delayMs ?? (type === "timeout" ? 30_000 : 0);
    const retryAfterMs = fault.retryAfterMs ?? (type === "429" ? 1_000 : 0);
    const status = fault.status ?? null;
    for (const [name, value] of Object.entries({ delayMs, retryAfterMs })) if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`faultPlan[${index}].${name} is invalid`);
    if (status !== null && (!Number.isSafeInteger(status) || status < 100 || status > 599)) throw new TypeError(`faultPlan[${index}].status is invalid`);
    const match = fault.match ?? {};
    requirePlainObject(match, `faultPlan[${index}].match`);
    for (const key of Object.keys(match)) if (!["method", "path", "logicalRequestId"].includes(key)) throw new TypeError(`faultPlan[${index}].match.${key} is not supported`);
    if (match.method && !["GET", "POST", "PATCH", "DELETE"].includes(match.method)) throw new TypeError("fault match method is invalid");
    if (match.path && typeof match.path !== "string") throw new TypeError("fault match path must be text");
    if (match.logicalRequestId && typeof match.logicalRequestId !== "string") throw new TypeError("fault logical request ID must be text");
    return { type, remaining: times, status, delayMs, retryAfterMs, match: clone(match) };
  });
}

function faultMatches(fault, request) {
  return fault.remaining > 0
    && (!fault.match.method || fault.match.method === request.method)
    && (!fault.match.path || fault.match.path === request.url.pathname)
    && (!fault.match.logicalRequestId || fault.match.logicalRequestId === request.logicalRequestId);
}

function serializeBody(initBody) {
  if (initBody === undefined || initBody === null) return { representation: { kind: "none" }, value: null };
  try {
    if (typeof initBody === "string") {
      const value = parseJsonStrict(initBody);
      return { representation: { kind: "text", text: initBody }, value };
    }
    if (typeof initBody === "object") {
      assertJsonValue(initBody, "body");
      return { representation: { kind: "json", value: clone(initBody) }, value: clone(initBody) };
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "FND-REST-VALIDATION", `Request body is not plain valid JSON: ${error.message}`);
  }
  throw new ApiError(400, "FND-REST-VALIDATION", "Request body must be a plain JSON value or JSON text.");
}

const TAGGED_BODY_ENCODING = "rejected-body-v1";

function taggedBodyRepresentation(value) {
  const seen = new Map();
  const nodes = [];
  const encode = (item) => {
    if (item === null) return { tag: "null" };
    if (typeof item === "string" || typeof item === "boolean") return { tag: "primitive", value: item };
    if (typeof item === "undefined") return { tag: "undefined" };
    if (typeof item === "number") {
      if (Number.isNaN(item)) return { tag: "nan" };
      if (item === Number.POSITIVE_INFINITY) return { tag: "positiveInfinity" };
      if (item === Number.NEGATIVE_INFINITY) return { tag: "negativeInfinity" };
      if (Object.is(item, -0)) return { tag: "negativeZero" };
      return { tag: "number", value: String(item) };
    }
    if (typeof item === "bigint") return { tag: "bigint", value: String(item) };
    if (typeof item === "function") return { tag: "function" };
    if (typeof item === "symbol") {
      return {
        tag: "symbol",
        globalKey: Symbol.keyFor(item) ?? null,
        description: item.description ?? null,
      };
    }
    if (seen.has(item)) return { tag: "reference", id: seen.get(item) };
    const id = nodes.length;
    seen.set(item, id);
    nodes.push(null);
    const prototype = Object.getPrototypeOf(item);
    let kind = "object";
    let prototypeKind = prototype === null ? "null" : prototype === Object.prototype ? "object" : "custom";
    let length = null;
    let lengthWritable = null;
    let dateValue = null;
    if (Array.isArray(item)) {
      kind = "array";
      prototypeKind = prototype === Array.prototype ? "array" : "custom";
      length = item.length;
      lengthWritable = Object.getOwnPropertyDescriptor(item, "length").writable;
    } else if (prototype === Date.prototype) {
      kind = "date";
      prototypeKind = "date";
      const milliseconds = Date.prototype.getTime.call(item);
      dateValue = Number.isNaN(milliseconds) ? null : new Date(milliseconds).toISOString();
    }
    const properties = [];
    for (const key of Reflect.ownKeys(item)) {
      if (kind === "array" && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      const property = {
        key: typeof key === "string"
          ? { kind: "string", value: key }
          : { kind: "symbol", globalKey: Symbol.keyFor(key) ?? null, description: key.description ?? null },
        enumerable: descriptor.enumerable,
        configurable: descriptor.configurable,
      };
      if ("value" in descriptor) {
        property.descriptor = "data";
        property.writable = descriptor.writable;
        property.value = encode(descriptor.value);
      } else {
        property.descriptor = "accessor";
        property.get = typeof descriptor.get === "function";
        property.set = typeof descriptor.set === "function";
      }
      properties.push(property);
    }
    nodes[id] = {
      kind,
      prototype: prototypeKind,
      length,
      lengthWritable,
      dateValue,
      properties,
    };
    return { tag: "reference", id };
  };
  return {
    encoding: TAGGED_BODY_ENCODING,
    root: encode(value),
    nodes,
  };
}

function bodyFromTaggedRepresentation(graph) {
  assertJsonValue(graph, "replay body representation");
  if (!graph || graph.encoding !== TAGGED_BODY_ENCODING || !Array.isArray(graph.nodes) || graph.nodes.length > 100_000) {
    throw new TypeError("invalid tagged replay body representation");
  }
  const values = graph.nodes.map((node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) throw new TypeError("invalid tagged replay body node");
    if (node.kind === "array") {
      if (!Number.isSafeInteger(node.length) || node.length < 0) throw new TypeError("invalid tagged replay array length");
      const value = new Array(node.length);
      if (node.prototype === "custom") Object.setPrototypeOf(value, {});
      else if (node.prototype !== "array") throw new TypeError("invalid tagged replay array prototype");
      return value;
    }
    if (node.kind === "date") {
      if (node.prototype !== "date" || (node.dateValue !== null && typeof node.dateValue !== "string")) throw new TypeError("invalid tagged replay date");
      return node.dateValue === null ? new Date(Number.NaN) : new Date(node.dateValue);
    }
    if (node.kind !== "object") throw new TypeError("invalid tagged replay body node kind");
    if (node.prototype === "null") return Object.create(null);
    if (node.prototype === "object") return {};
    if (node.prototype === "custom") return Object.create({ taggedReplayPrototype: true });
    throw new TypeError("invalid tagged replay object prototype");
  });
  const decode = (encoded) => {
    if (!encoded || typeof encoded !== "object" || Array.isArray(encoded)) throw new TypeError("invalid tagged replay value");
    if (encoded.tag === "null") return null;
    if (encoded.tag === "primitive") {
      if (typeof encoded.value !== "string" && typeof encoded.value !== "boolean") throw new TypeError("invalid tagged replay primitive");
      return encoded.value;
    }
    if (encoded.tag === "undefined") return undefined;
    if (encoded.tag === "nan") return Number.NaN;
    if (encoded.tag === "positiveInfinity") return Number.POSITIVE_INFINITY;
    if (encoded.tag === "negativeInfinity") return Number.NEGATIVE_INFINITY;
    if (encoded.tag === "negativeZero") return -0;
    if (encoded.tag === "number") {
      if (typeof encoded.value !== "string" || !Number.isFinite(Number(encoded.value))) throw new TypeError("invalid tagged replay number");
      return Number(encoded.value);
    }
    if (encoded.tag === "bigint") {
      if (typeof encoded.value !== "string" || !/^-?(?:0|[1-9]\d*)$/.test(encoded.value)) throw new TypeError("invalid tagged replay bigint");
      return BigInt(encoded.value);
    }
    if (encoded.tag === "function") return function taggedReplayFunction() {};
    if (encoded.tag === "symbol") {
      if (encoded.globalKey !== null && typeof encoded.globalKey !== "string") throw new TypeError("invalid tagged replay symbol");
      if (encoded.description !== null && typeof encoded.description !== "string") throw new TypeError("invalid tagged replay symbol");
      return encoded.globalKey === null ? Symbol(encoded.description ?? undefined) : Symbol.for(encoded.globalKey);
    }
    if (encoded.tag === "reference") {
      if (!Number.isSafeInteger(encoded.id) || encoded.id < 0 || encoded.id >= values.length) throw new TypeError("invalid tagged replay reference");
      return values[encoded.id];
    }
    throw new TypeError("unknown tagged replay value");
  };
  const decodeKey = (encoded) => {
    if (!encoded || typeof encoded !== "object" || Array.isArray(encoded)) throw new TypeError("invalid tagged replay property key");
    if (encoded.kind === "string" && typeof encoded.value === "string") return encoded.value;
    if (encoded.kind === "symbol") {
      if (encoded.globalKey !== null && typeof encoded.globalKey !== "string") throw new TypeError("invalid tagged replay symbol key");
      if (encoded.description !== null && typeof encoded.description !== "string") throw new TypeError("invalid tagged replay symbol key");
      return encoded.globalKey === null ? Symbol(encoded.description ?? undefined) : Symbol.for(encoded.globalKey);
    }
    throw new TypeError("invalid tagged replay property key");
  };
  graph.nodes.forEach((node, index) => {
    if (!Array.isArray(node.properties)) throw new TypeError("invalid tagged replay properties");
    for (const property of node.properties) {
      if (!property || typeof property !== "object" || Array.isArray(property)) throw new TypeError("invalid tagged replay property");
      const descriptor = {
        enumerable: property.enumerable === true,
        configurable: property.configurable === true,
      };
      if (property.descriptor === "data") {
        descriptor.writable = property.writable === true;
        descriptor.value = decode(property.value);
      } else if (property.descriptor === "accessor") {
        descriptor.get = property.get === true ? function taggedReplayGetter() { return undefined; } : undefined;
        descriptor.set = property.set === true ? function taggedReplaySetter() {} : undefined;
      } else throw new TypeError("invalid tagged replay property descriptor");
      Object.defineProperty(values[index], decodeKey(property.key), descriptor);
    }
    if (node.kind === "array" && node.lengthWritable === false) {
      Object.defineProperty(values[index], "length", { writable: false });
    }
  });
  return decode(graph.root);
}

function bodyFromRepresentation(representation) {
  if (representation.kind === "none") return undefined;
  if (representation.kind === "text") return representation.text;
  if (representation.kind === "json") return clone(representation.value);
  if (representation.kind === "tagged") return bodyFromTaggedRepresentation(representation.graph);
  if (representation.kind === "invalid") {
    if (representation.category === "nonfinite") return { invalid: Number.NaN };
    if (representation.category === "recursive") {
      const value = {};
      value.invalid = value;
      return value;
    }
    if (representation.category === "accessor") {
      const value = {};
      Object.defineProperty(value, "invalid", { enumerable: true, get: () => true });
      return value;
    }
    if (representation.category === "sparse") {
      const value = [];
      value.length = 1;
      return value;
    }
    if (representation.category === "unsupported") return { invalid: 1n };
    const value = Object.create({ inherited: true });
    value.invalid = true;
    return value;
  }
  throw new TypeError("unknown replay body representation");
}

function failedBodyRepresentation(body, error) {
  if (body === undefined || body === null) return { kind: "none" };
  if (typeof body === "string") return { kind: "text", text: body };
  try {
    return { kind: "tagged", graph: taggedBodyRepresentation(body) };
  } catch {
    // Preserve support for unusual proxies whose metadata cannot be inspected.
  }
  const message = error?.message || "";
  const category = message.includes("non-finite") ? "nonfinite"
    : message.includes("recursive") ? "recursive"
      : message.includes("plain enumerable data property") ? "accessor"
        : message.includes("sparse array") ? "sparse"
          : message.includes("unsupported") ? "unsupported"
            : "prototype";
  return { kind: "invalid", category };
}

function replayInput(input) {
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  if (typeof input === "string") return input;
  return { kind: "unsupported", type: typeof input };
}

function replayHeaders(input, init) {
  try {
    const inherited = typeof Request !== "undefined" && input instanceof Request ? input.headers : {};
    const headers = new TwinHeaders(inherited);
    const explicit = new TwinHeaders(init?.headers || {});
    for (const [name, value] of explicit) headers.set(name, value);
    return headers.toObject();
  } catch {
    return {};
  }
}

function replayMethod(input, init) {
  const inherited = typeof Request !== "undefined" && input instanceof Request ? input.method : "GET";
  try { return String(init?.method || inherited || "GET").toUpperCase(); } catch { return "GET"; }
}

function normalizeInput(input, init, logicalOrdinal, generation) {
  let rawUrl;
  let inheritedMethod;
  let inheritedHeaders;
  if (typeof Request !== "undefined" && input instanceof Request) {
    rawUrl = input.url;
    inheritedMethod = input.method;
    inheritedHeaders = input.headers;
    if (init.body === undefined && input.body) throw new TypeError("Request objects with bodies are unsupported; pass init.body explicitly");
  } else if (input instanceof URL) rawUrl = input.href;
  else if (typeof input === "string") rawUrl = input;
  else throw new TypeError("request input must be a URL, string, or bodyless Request");
  const rawPath = String(rawUrl).split(/[?#]/, 1)[0];
  const traversalPath = rawPath.replace(/%2e/gi, ".");
  if (rawPath.includes("\\") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(traversalPath)) {
    throw new ApiError(400, "FND-REST-URI", "The resource path contains a traversal segment.");
  }
  let url;
  try { url = new URL(rawUrl, HOST); } catch { throw new TypeError("request URL is invalid"); }
  if (url.username || url.password) throw new TypeError("request URL credentials are unsupported");
  const method = String(init.method || inheritedMethod || "GET").toUpperCase();
  if (!["GET", "POST", "PATCH", "DELETE"].includes(method)) throw new ApiError(405, "FND-REST-METHOD", `Method ${method} is not supported.`);
  const headers = new TwinHeaders(inheritedHeaders || {});
  const explicit = new TwinHeaders(init.headers || {});
  for (const [name, value] of explicit) headers.set(name, value);
  const suppliedLogicalId = headers.get("x-logical-request-id");
  const logicalRequestId = suppliedLogicalId || `logical-${generation}-${String(logicalOrdinal).padStart(6, "0")}`;
  requireText(logicalRequestId, "x-logical-request-id", 120);
  headers.set("x-logical-request-id", logicalRequestId);
  const body = serializeBody(init.body);
  return {
    url,
    method,
    headers,
    body: body.value,
    bodyRepresentation: body.representation,
    logicalRequestId,
    explicitLogicalId: Boolean(suppliedLogicalId),
  };
}

function operationFingerprint(request) {
  const headers = request.headers.toObject();
  delete headers["x-logical-request-id"];
  return sha256(canonicalStringify({
    method: request.method,
    path: `${request.url.pathname}${request.url.search}`,
    headers,
    body: request.bodyRepresentation,
  }));
}

function projectedState(state) {
  return {
    resources: clone(state.resources),
    counters: clone(state.counters),
    revisions: clone(state.revisions),
    generation: state.generation,
    clockMs: state.clockMs,
  };
}

function touch(projected, resource, identifier, isNew = false) {
  if (isNew) projected.revisions[resource][identifier] = 1;
  else projected.revisions[resource][identifier] = (projected.revisions[resource][identifier] || 0) + 1;
}

function removeRevision(projected, resource, identifier) {
  delete projected.revisions[resource][identifier];
}

function addRecord(projected, resource, record) {
  projected.resources[resource].push(record);
  touch(projected, resource, record[TENANT_SCHEMA.resources[resource].key], true);
}

function removeRecord(projected, resource, identifier) {
  const key = TENANT_SCHEMA.resources[resource].key;
  projected.resources[resource] = projected.resources[resource].filter((item) => item[key] !== identifier);
  removeRevision(projected, resource, identifier);
}

function nextDocument(projected, counterName, prefix) {
  const ordinal = projected.counters[counterName];
  projected.counters[counterName] += 1;
  return `${prefix}${String(ordinal).padStart(4, "0")}`;
}

function newIdentifier(seed, resource, semanticKey) {
  return uuidv5(seed.namespace, `static-oracle-fusion/${resource}/${semanticKey}`);
}

function updateHeaderTotals(projected, resource, identifier) {
  if (resource === "requisitions") {
    const header = findRecord(projected, "requisitions", identifier);
    const lines = projected.resources.requisitionLines.filter((line) => line.RequisitionHeaderId === identifier);
    const totalMinor = safeInteger(
      lines.reduce((sum, line) => sum + BigInt(line.LineAmountMinor), 0n),
      "requisition total",
    );
    header.TotalAmountMinor = totalMinor;
    header.TotalAmount = scaledDecimal(BigInt(totalMinor), 2);
  }
  if (resource === "purchaseOrders") {
    const header = findRecord(projected, "purchaseOrders", identifier);
    const lines = projected.resources.purchaseOrderLines.filter((line) => line.POHeaderId === identifier);
    for (const [headerField, lineField] of [
      ["OrderedQuantity", "OrderedQuantity"],
      ["ReceivedQuantity", "ReceivedQuantity"],
      ["ReturnedQuantity", "ReturnedQuantity"],
      ["OpenQuantity", "OpenQuantity"],
    ]) {
      header[headerField] = scaledDecimal(lines.reduce((sum, line) => sum + decimalParts(line[lineField], 3), 0n), 3);
    }
    header.TotalAmountMinor = safeInteger(
      lines.reduce((sum, line) => sum + BigInt(line.LineAmountMinor), 0n),
      "purchase order total",
    );
    header.TotalAmount = scaledDecimal(BigInt(header.TotalAmountMinor), 2);
  }
}

function appendHistory(projected, seed, documentType, documentId, documentNumber, action, fromStatus, toStatus, actor, comment, now) {
  const existing = projected.resources.documentHistory.filter((item) => item.DocumentId === documentId);
  const sequence = existing.length + 1;
  const id = newIdentifier(seed, "documentHistory", `${documentId}-${String(sequence).padStart(3, "0")}-${action}`);
  addRecord(projected, "documentHistory", {
    HistoryId: id,
    DocumentType: documentType,
    DocumentId: documentId,
    DocumentNumber: documentNumber,
    Sequence: sequence,
    Action: action,
    FromStatus: fromStatus,
    ToStatus: toStatus,
    ActorId: actor?.ProcurementAgentId ?? null,
    Actor: actor?.DisplayName ?? "Procurement Simulator",
    Comment: comment ?? null,
    ActionDate: now,
  });
}

function assignApproval(projected, seed, documentType, documentId, documentNumber, order, assignee, now) {
  const id = newIdentifier(seed, "approvalTasks", `${documentId}-${String(order).padStart(2, "0")}`);
  addRecord(projected, "approvalTasks", {
    ApprovalTaskId: id,
    DocumentType: documentType,
    DocumentId: documentId,
    DocumentNumber: documentNumber,
    TaskOrder: order,
    AssigneeId: assignee.ProcurementAgentId,
    Assignee: assignee.DisplayName,
    Status: "Assigned",
    AssignedDate: now,
    CompletedDate: null,
    Comment: null,
  });
  return findRecord(projected, "approvalTasks", id);
}

function activeApproval(projected, documentId) {
  return projected.resources.approvalTasks
    .filter((item) => item.DocumentId === documentId && item.Status === "Assigned")
    .sort((left, right) => left.TaskOrder - right.TaskOrder)[0] || null;
}

function approvalAssignee(projected, businessUnitId) {
  return projected.resources.procurementAgents.find((agent) => agent.ActiveFlag && agent.BusinessUnitId === businessUnitId)
    || projected.resources.procurementAgents.find((agent) => agent.ActiveFlag && agent.Role === "Procurement Manager");
}

function requireLookup(projected, resource, identifier, path) {
  const record = findRecord(projected, resource, requireId(identifier, path));
  if (!record) throw new ApiError(400, "FND-REST-REFERENCE", `${path} does not resolve to ${resource}.`);
  return record;
}

function currentEtag(state, resource, identifier) {
  const record = findRecord(state, resource, identifier);
  if (!record) return null;
  const revision = state.revisions[resource][identifier];
  return `W/"g${state.generation}-r${revision}-${sha256(canonicalStringify(record)).slice(0, 16)}"`;
}

function requireEtag(state, route, headers) {
  const supplied = headers.get("if-match");
  if (!supplied) throw new ApiError(428, "FND-REST-ETAG-REQUIRED", "If-Match is required for this mutation.");
  const expected = currentEtag(state, route.resource, route.identifier);
  if (supplied !== "*" && supplied !== expected) throw new ApiError(412, "FND-REST-ETAG-MISMATCH", "The record changed after it was read; refresh and retry with the current ETag.");
}

function ensureNoDuplicateIds(items, field, path) {
  const seen = new Set();
  for (const [index, item] of items.entries()) {
    const value = item[field];
    if (seen.has(value)) throw new ApiError(400, "FND-REST-VALIDATION", `${path}[${index}].${field} is duplicated.`);
    seen.add(value);
  }
}

function requireLifecycleTransition(lifecycle, fromStatus, toStatus) {
  const allowed = TENANT_SCHEMA.lifecycles[lifecycle]?.transitions[fromStatus] || [];
  if (!allowed.includes(toStatus)) {
    throw new ApiError(409, "FND-REST-STATE", `The ${lifecycle} transition from ${fromStatus} to ${toStatus} is not declared.`);
  }
}

function purchaseOrderChildStatus(poStatus, openQuantity) {
  if (["Draft", "Pending Approval", "Canceled", "Closed for Receiving"].includes(poStatus)) return poStatus;
  if (poStatus === "Closed") return "Closed";
  return openQuantity === 0n ? "Closed" : "Open";
}

function receiptRequestStatus(poStatus, openQuantity) {
  if (poStatus === "Draft") return "Not Ready";
  if (["Pending Approval", "Canceled"].includes(poStatus)) return "On Hold";
  if (["Closed", "Closed for Receiving"].includes(poStatus) || openQuantity === 0n) return "Closed";
  return "Open";
}

function validateProjected(projected) {
  for (const [resource, records] of Object.entries(projected.resources)) {
    const definition = TENANT_SCHEMA.resources[resource];
    const ids = new Set();
    for (const record of records) {
      const identifier = record[definition.key];
      if (ids.has(identifier)) throw new ApiError(409, "FND-REST-CONFLICT", `${resource} contains a duplicate identifier.`);
      ids.add(identifier);
      for (const [fieldName, fieldDefinition] of Object.entries(definition.fields)) {
        if (!(fieldName in record)) throw new ApiError(500, "FND-REST-INTEGRITY", `${resource}.${fieldName} is missing.`);
        validateTypedValue(record[fieldName], fieldDefinition, `${resource}.${fieldName}`);
      }
    }
  }
  for (const [resource, naturalKey] of [
    ["suppliers", "SupplierNumber"],
    ["supplierSites", "SiteCode"],
    ["requisitions", "RequisitionNumber"],
    ["purchaseOrders", "OrderNumber"],
    ["receipts", "ReceiptNumber"],
    ["supplierInvoices", "InvoiceNumber"],
  ]) {
    const values = projected.resources[resource].map((record) => record[naturalKey]);
    if (new Set(values).size !== values.length) throw new ApiError(409, "FND-REST-INTEGRITY", `${resource}.${naturalKey} must be unique.`);
  }
  for (const site of projected.resources.supplierSites) {
    const supplier = findRecord(projected, "suppliers", site.SupplierId);
    if (site.CurrencyCode !== supplier.CurrencyCode) throw new ApiError(409, "FND-REST-INTEGRITY", "Supplier site currency must match its supplier.");
  }
  const ids = Object.fromEntries(Object.entries(projected.resources).map(([resource, records]) => {
    const key = TENANT_SCHEMA.resources[resource].key;
    return [resource, new Set(records.map((item) => item[key]))];
  }));
  const relations = [
    ["supplierSites", "SupplierId", "suppliers"], ["supplierSites", "ProcurementBUId", "businessUnits"],
    ["procurementAgents", "BusinessUnitId", "businessUnits"],
    ["inventoryOrganizations", "BusinessUnitId", "businessUnits"],
    ["deliverToLocations", "InventoryOrganizationId", "inventoryOrganizations"],
    ["requisitions", "BusinessUnitId", "businessUnits"], ["requisitions", "RequesterId", "procurementAgents"],
    ["requisitionLines", "RequisitionHeaderId", "requisitions"], ["requisitionLines", "SupplierId", "suppliers"],
    ["requisitionLines", "SupplierSiteId", "supplierSites"], ["requisitionLines", "DeliverToLocationId", "deliverToLocations"],
    ["purchaseOrders", "SupplierId", "suppliers"], ["purchaseOrders", "SupplierSiteId", "supplierSites"],
    ["purchaseOrders", "ProcurementBUId", "businessUnits"], ["purchaseOrders", "ProcurementAgentId", "procurementAgents"],
    ["purchaseOrderLines", "POHeaderId", "purchaseOrders"], ["purchaseOrderLines", "RequisitionLineId", "requisitionLines"],
    ["purchaseOrderLines", "RequisitionHeaderId", "requisitions"],
    ["purchaseOrderSchedules", "POHeaderId", "purchaseOrders"], ["purchaseOrderSchedules", "POLineId", "purchaseOrderLines"],
    ["purchaseOrderSchedules", "DeliverToLocationId", "deliverToLocations"], ["purchaseOrderSchedules", "InventoryOrganizationId", "inventoryOrganizations"],
    ["purchaseOrderDistributions", "POHeaderId", "purchaseOrders"], ["purchaseOrderDistributions", "POLineId", "purchaseOrderLines"],
    ["purchaseOrderDistributions", "ScheduleId", "purchaseOrderSchedules"], ["purchaseOrderDistributions", "BusinessUnitId", "businessUnits"],
    ["receivingReceiptRequests", "POHeaderId", "purchaseOrders"], ["receivingReceiptRequests", "POLineId", "purchaseOrderLines"],
    ["receivingReceiptRequests", "ScheduleId", "purchaseOrderSchedules"], ["receivingReceiptRequests", "SupplierId", "suppliers"],
    ["receivingReceiptRequests", "InventoryOrganizationId", "inventoryOrganizations"], ["receivingReceiptRequests", "DeliverToLocationId", "deliverToLocations"],
    ["receipts", "POHeaderId", "purchaseOrders"], ["receiptLines", "ReceiptHeaderId", "receipts"],
    ["receipts", "SupplierId", "suppliers"], ["receipts", "BusinessUnitId", "businessUnits"], ["receipts", "InventoryOrganizationId", "inventoryOrganizations"],
    ["receiptLines", "POHeaderId", "purchaseOrders"], ["receiptLines", "POLineId", "purchaseOrderLines"],
    ["receiptLines", "ScheduleId", "purchaseOrderSchedules"], ["receiptLines", "InventoryOrganizationId", "inventoryOrganizations"],
    ["receiptLines", "DeliverToLocationId", "deliverToLocations"], ["supplierInvoices", "POHeaderId", "purchaseOrders"],
    ["supplierInvoices", "SupplierId", "suppliers"], ["supplierInvoices", "SupplierSiteId", "supplierSites"], ["supplierInvoices", "BusinessUnitId", "businessUnits"],
    ["supplierInvoiceLines", "InvoiceId", "supplierInvoices"], ["supplierInvoiceLines", "POHeaderId", "purchaseOrders"],
    ["supplierInvoiceLines", "POLineId", "purchaseOrderLines"], ["supplierInvoiceLines", "ReceiptLineId", "receiptLines"],
    ["approvalTasks", "AssigneeId", "procurementAgents"],
  ];
  for (const [resource, field, target] of relations) {
    for (const record of projected.resources[resource]) if (!ids[target].has(record[field])) throw new ApiError(409, "FND-REST-INTEGRITY", `${resource}.${field} does not resolve.`);
  }
  for (const task of projected.resources.approvalTasks) {
    const target = task.DocumentType === "Requisition" ? "requisitions" : "purchaseOrders";
    if (!ids[target].has(task.DocumentId)) throw new ApiError(409, "FND-REST-INTEGRITY", "Approval task document does not resolve.");
  }
  const historyTargets = { Requisition: "requisitions", "Purchase Order": "purchaseOrders", Receipt: "receipts" };
  for (const item of projected.resources.documentHistory) {
    const target = historyTargets[item.DocumentType];
    if (!target || !ids[target].has(item.DocumentId)) throw new ApiError(409, "FND-REST-INTEGRITY", "Document history target does not resolve.");
  }
  for (const [documentType, resource] of Object.entries(historyTargets)) {
    const key = TENANT_SCHEMA.resources[resource].key;
    const lifecycle = resource;
    for (const document of projected.resources[resource]) {
      const history = projected.resources.documentHistory
        .filter((item) => item.DocumentType === documentType && item.DocumentId === document[key])
        .sort((left, right) => left.Sequence - right.Sequence);
      if (!history.length) throw new ApiError(409, "FND-REST-INTEGRITY", `${documentType} history is missing.`);
      let prior = null;
      let priorDate = null;
      for (const [index, event] of history.entries()) {
        if (event.Sequence !== index + 1 || event.FromStatus !== prior || (priorDate && event.ActionDate < priorDate)) {
          throw new ApiError(409, "FND-REST-INTEGRITY", `${documentType} history prior status, sequence, or chronology is inconsistent.`);
        }
        if (prior !== null) requireLifecycleTransition(lifecycle, prior, event.ToStatus);
        prior = event.ToStatus;
        priorDate = event.ActionDate;
      }
      if (prior !== document.Status || document.LastUpdateDate < priorDate) {
        throw new ApiError(409, "FND-REST-INTEGRITY", `${documentType} history does not reach its current status and update time.`);
      }
    }
  }
  const reqLines = indexRecords(projected, "requisitionLines", "RequisitionHeaderId");
  for (const header of projected.resources.requisitions) {
    const lines = reqLines.get(header.RequisitionHeaderId) || [];
    const requester = findRecord(projected, "procurementAgents", header.RequesterId);
    if (requester.BusinessUnitId !== header.BusinessUnitId) throw new ApiError(409, "FND-REST-INTEGRITY", "Requisition requester business unit is inconsistent.");
    const total = lines.reduce((sum, line) => sum + BigInt(line.LineAmountMinor), 0n);
    if (total !== BigInt(header.TotalAmountMinor) || scaledDecimal(total, 2) !== header.TotalAmount) throw new ApiError(409, "FND-REST-INTEGRITY", "Requisition total does not equal its lines.");
    for (const line of lines) {
      const ordered = decimalParts(line.OrderedQuantity, 3);
      if (ordered > decimalParts(line.Quantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "A requisition line would be overordered.");
      const open = decimalParts(line.Quantity, 3) - ordered;
      const expectedStatus = ["Partially Ordered", "Ordered"].includes(header.Status)
        ? (ordered === 0n ? "Approved" : open === 0n ? "Ordered" : "Partially Ordered")
        : header.Status;
      if (decimalParts(line.OpenQuantity, 3) !== open || line.Status !== expectedStatus) throw new ApiError(409, "FND-REST-INTEGRITY", "Requisition line open quantity or lifecycle status is inconsistent.");
      if (line.LineAmountMinor !== amountMinor(line.Quantity, line.UnitPrice)) throw new ApiError(409, "FND-REST-INTEGRITY", "A requisition line amount is inconsistent.");
      const site = findRecord(projected, "supplierSites", line.SupplierSiteId);
      if (site.SupplierId !== line.SupplierId || site.ProcurementBUId !== header.BusinessUnitId) throw new ApiError(409, "FND-REST-INTEGRITY", "Requisition supplier, site, and business unit are inconsistent.");
      const location = findRecord(projected, "deliverToLocations", line.DeliverToLocationId);
      const organization = findRecord(projected, "inventoryOrganizations", location.InventoryOrganizationId);
      if (organization.BusinessUnitId !== header.BusinessUnitId) throw new ApiError(409, "FND-REST-INTEGRITY", "Requisition deliver-to organization business unit is inconsistent.");
    }
  }
  const poLines = indexRecords(projected, "purchaseOrderLines", "POHeaderId");
  const schedulesByLine = indexRecords(projected, "purchaseOrderSchedules", "POLineId");
  const requestsBySchedule = indexRecords(projected, "receivingReceiptRequests", "ScheduleId");
  const receiptTotals = new Map();
  for (const line of projected.resources.receiptLines) {
    const current = receiptTotals.get(line.POLineId) || { received: 0n, returned: 0n };
    current.received += decimalParts(line.ReceivedQuantity, 3);
    current.returned += decimalParts(line.ReturnedQuantity, 3);
    if (decimalParts(line.ReturnedQuantity, 3) > decimalParts(line.ReceivedQuantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "A receipt line would be overreturned.");
    receiptTotals.set(line.POLineId, current);
  }
  for (const header of projected.resources.purchaseOrders) {
    const lines = poLines.get(header.POHeaderId) || [];
    const agent = findRecord(projected, "procurementAgents", header.ProcurementAgentId);
    if (agent.BusinessUnitId !== header.ProcurementBUId) throw new ApiError(409, "FND-REST-INTEGRITY", "Purchase order agent business unit is inconsistent.");
    const total = lines.reduce((sum, line) => sum + BigInt(line.LineAmountMinor), 0n);
    if (total !== BigInt(header.TotalAmountMinor)) throw new ApiError(409, "FND-REST-INTEGRITY", "Purchase order total does not equal its lines.");
    for (const [headerField, lineField] of [
      ["OrderedQuantity", "OrderedQuantity"],
      ["ReceivedQuantity", "ReceivedQuantity"],
      ["ReturnedQuantity", "ReturnedQuantity"],
      ["OpenQuantity", "OpenQuantity"],
    ]) {
      const derived = lines.reduce((sum, line) => sum + decimalParts(line[lineField], 3), 0n);
      if (decimalParts(header[headerField], 3) !== derived) throw new ApiError(409, "FND-REST-INTEGRITY", `Purchase order ${headerField} does not equal its lines.`);
    }
    for (const line of lines) {
      const reqLine = findRecord(projected, "requisitionLines", line.RequisitionLineId);
      if (reqLine.SupplierId !== header.SupplierId || reqLine.SupplierSiteId !== header.SupplierSiteId || line.UOMCode !== reqLine.UOMCode || line.UnitPrice !== reqLine.UnitPrice) {
        throw new ApiError(409, "FND-REST-INTEGRITY", "Purchase order lineage supplier, site, UOM, or price is inconsistent.");
      }
      const aggregate = receiptTotals.get(line.POLineId) || { received: 0n, returned: 0n };
      const ordered = decimalParts(line.OrderedQuantity, 3);
      const net = aggregate.received - aggregate.returned;
      if (aggregate.returned > aggregate.received || net > ordered) throw new ApiError(409, "FND-REST-INTEGRITY", "The transaction would overreceive or overreturn a PO line.");
      if (decimalParts(line.ReceivedQuantity, 3) !== aggregate.received || decimalParts(line.ReturnedQuantity, 3) !== aggregate.returned || decimalParts(line.OpenQuantity, 3) !== ordered - net) {
        throw new ApiError(409, "FND-REST-INTEGRITY", "PO receipt-derived quantities are inconsistent.");
      }
      const schedules = schedulesByLine.get(line.POLineId) || [];
      if (schedules.length !== 1) throw new ApiError(409, "FND-REST-INTEGRITY", "Each PO line must have one schedule in this profile.");
      const schedule = schedules[0];
      const open = decimalParts(line.OpenQuantity, 3);
      const expectedStatus = purchaseOrderChildStatus(header.Status, open);
      if (schedule.POHeaderId !== header.POHeaderId
        || schedule.Quantity !== line.OrderedQuantity
        || schedule.ReceivedQuantity !== line.ReceivedQuantity
        || schedule.ReturnedQuantity !== line.ReturnedQuantity
        || schedule.OpenQuantity !== line.OpenQuantity
        || line.Status !== expectedStatus
        || schedule.Status !== expectedStatus) {
        throw new ApiError(409, "FND-REST-INTEGRITY", "PO line/schedule ancestry, quantities, or lifecycle status is inconsistent.");
      }
      const requests = requestsBySchedule.get(schedule.ScheduleId) || [];
      if (requests.length !== 1) throw new ApiError(409, "FND-REST-INTEGRITY", "Each PO schedule must have one receipt request.");
      const request = requests[0];
      if (request.POHeaderId !== header.POHeaderId
        || request.POLineId !== line.POLineId
        || request.ReceivedQuantity !== line.NetReceivedQuantity
        || request.OpenQuantity !== line.OpenQuantity
        || request.Status !== receiptRequestStatus(header.Status, open)) {
        throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt request ancestry, quantities, or lifecycle status is inconsistent.");
      }
    }
  }
  for (const receipt of projected.resources.receipts) {
    const lines = projected.resources.receiptLines.filter((line) => line.ReceiptHeaderId === receipt.ReceiptHeaderId);
    const po = findRecord(projected, "purchaseOrders", receipt.POHeaderId);
    if (lines.length !== receipt.LineCount
      || lines.some((line) => line.InventoryOrganizationId !== receipt.InventoryOrganizationId)
      || receipt.SupplierId !== po.SupplierId
      || receipt.BusinessUnitId !== po.ProcurementBUId) {
      throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt header lineage, line count, or inventory organization is inconsistent.");
    }
    const expectedStatus = lines.every((line) => decimalParts(line.ReturnedQuantity, 3) === 0n)
      ? "Received"
      : lines.every((line) => decimalParts(line.NetQuantity, 3) === 0n)
        ? "Returned"
        : "Partially Returned";
    if (receipt.Status !== expectedStatus || lines.some((line) => {
      const net = decimalParts(line.ReceivedQuantity, 3) - decimalParts(line.ReturnedQuantity, 3);
      const status = decimalParts(line.ReturnedQuantity, 3) === 0n ? "Received" : net === 0n ? "Returned" : "Partially Returned";
      return decimalParts(line.NetQuantity, 3) !== net || line.Status !== status;
    })) throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt line net quantity or lifecycle status is inconsistent.");
  }
  const invoiceLines = indexRecords(projected, "supplierInvoiceLines", "InvoiceId");
  const invoicedByPoLine = new Map();
  const invoicedByReceiptLine = new Map();
  for (const line of projected.resources.supplierInvoiceLines) {
    invoicedByPoLine.set(line.POLineId, (invoicedByPoLine.get(line.POLineId) || 0n) + decimalParts(line.Quantity, 3));
    invoicedByReceiptLine.set(line.ReceiptLineId, (invoicedByReceiptLine.get(line.ReceiptLineId) || 0n) + decimalParts(line.Quantity, 3));
    const receiptLine = findRecord(projected, "receiptLines", line.ReceiptLineId);
    if (receiptLine.POLineId !== line.POLineId || receiptLine.POHeaderId !== line.POHeaderId) throw new ApiError(409, "FND-REST-INTEGRITY", "Invoice receipt-line ancestry is inconsistent.");
  }
  for (const [poLineId, invoiced] of invoicedByPoLine) {
    const poLine = findRecord(projected, "purchaseOrderLines", poLineId);
    if (invoiced > decimalParts(poLine.NetReceivedQuantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "A receipt return would reduce net received quantity below invoiced quantity.");
  }
  for (const [receiptLineId, invoiced] of invoicedByReceiptLine) {
    const receiptLine = findRecord(projected, "receiptLines", receiptLineId);
    if (invoiced > decimalParts(receiptLine.NetQuantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "Invoice quantity exceeds its referenced receipt-line net quantity.");
  }
  for (const invoice of projected.resources.supplierInvoices) {
    const lines = invoiceLines.get(invoice.InvoiceId) || [];
    const po = findRecord(projected, "purchaseOrders", invoice.POHeaderId);
    const total = lines.reduce((sum, line) => sum + BigInt(line.LineAmountMinor), 0n);
    if (total !== BigInt(invoice.InvoiceAmountMinor)
      || lines.some((line) => line.POHeaderId !== invoice.POHeaderId || findRecord(projected, "purchaseOrderLines", line.POLineId).POHeaderId !== invoice.POHeaderId)
      || invoice.SupplierId !== po.SupplierId
      || invoice.SupplierSiteId !== po.SupplierSiteId
      || invoice.BusinessUnitId !== po.ProcurementBUId
      || invoice.CurrencyCode !== po.CurrencyCode) {
      throw new ApiError(409, "FND-REST-INTEGRITY", "Supplier invoice totals or PO lineage are inconsistent.");
    }
  }
}

export class ProcurementTwin {
  constructor(options = {}) {
    requirePlainObject(options, "options");
    for (const key of Object.keys(options)) if (!["seed", "retry"].includes(key)) throw new TypeError(`options.${key} is not supported`);
    if (!options.seed) throw new TypeError("createProcurementTwin requires the generated seed");
    validateSeed(options.seed);
    this._seed = clone(options.seed);
    this._retry = normalizeRetry(options.retry || {});
    this._resources = clone(options.seed.resources);
    this._counters = clone(options.seed.counters);
    this._revisions = initializeRevisions(this._resources);
    this._generation = 0;
    this._clockMs = Date.parse(options.seed.epoch);
    this._faults = [];
    this._trace = [];
    this._operations = [];
    this._logicalOrdinal = 1;
    this._journalOrdinal = 1;
    this._outcomeOrdinal = 1;
    this._settlementOrdinal = 1;
    this._commitOrdinal = 1;
    this._nextConcurrencyGroup = 1;
    this._activeConcurrencyGroup = null;
    this._activeCalls = new Set();
    this._traceOrdinal = 1;
    this._idempotency = new Map();
    this._reservations = new Map();
    this._recordOperations = true;
    validateProjected(this._stateReference());
  }

  _stateReference() {
    return {
      resources: this._resources,
      counters: this._counters,
      revisions: this._revisions,
      generation: this._generation,
      clockMs: this._clockMs,
    };
  }

  _traceEvent(type, detail = {}) {
    const event = {
      sequence: this._traceOrdinal,
      at: iso(this._clockMs),
      type,
      ...clone(detail),
    };
    this._traceOrdinal += 1;
    this._trace.push(event);
    return event;
  }

  _journalOperation(operation, concurrencyGroup = this._activeConcurrencyGroup) {
    operation.journalOrdinal = this._journalOrdinal;
    operation.concurrencyGroup = concurrencyGroup;
    this._journalOrdinal += 1;
    if (this._recordOperations) this._operations.push(operation);
    return operation;
  }

  _recordOutcome(operation, outcome) {
    if (operation.outcome !== null) throw new ProcurementTwinError("A request outcome was recorded more than once.");
    operation.outcome = outcome;
    operation.outcomeOrdinal = this._outcomeOrdinal;
    this._outcomeOrdinal += 1;
  }

  _responseOutcome(response) {
    return { kind: "response", status: response.status, bodySha256: sha256(response._bodyText) };
  }

  _errorOutcome(error) {
    return { kind: "error", name: error.name, code: error.code || null, message: error.message };
  }

  _normalizedRequestOperation(type, request, logicalOrdinal, fingerprint, throwOnExhaustion) {
    return {
      type,
      logicalOrdinal,
      invocationOrdinal: logicalOrdinal,
      input: `${request.url.pathname}${request.url.search}`,
      method: request.method,
      url: `${request.url.pathname}${request.url.search}`,
      headers: request.headers.toObject(),
      body: clone(request.bodyRepresentation),
      logicalRequestId: request.logicalRequestId,
      fingerprint,
      requestMode: throwOnExhaustion ? "request" : "fetch",
      outcome: null,
      outcomeOrdinal: null,
      settlementOrdinal: null,
      commitOrdinal: null,
    };
  }

  get trace() {
    return clone(this._trace);
  }

  get schema() {
    return clone(TENANT_SCHEMA);
  }

  get tenant() {
    return clone(TENANT_CONFIG.tenant);
  }

  get generation() {
    return this._generation;
  }

  clock = Object.freeze({
    now: () => iso(this._clockMs),
  });

  now() {
    return iso(this._clockMs);
  }

  advanceTime(milliseconds) {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new TypeError("virtual time advance must be a nonnegative safe integer");
    this._journalOperation({ type: "advanceTime", milliseconds });
    this._clockMs = advancedClock(this._clockMs, milliseconds);
    this._traceEvent("clock.advance", { milliseconds });
    return this.now();
  }

  setFaultPlan(plan) {
    const normalized = normalizeFaultPlan(plan);
    this._faults = normalized;
    this._journalOperation({ type: "setFaultPlan", plan: clone(plan) });
    this._traceEvent("faults.set", { count: normalized.length });
  }

  clearFaults() {
    this._faults = [];
    this._journalOperation({ type: "clearFaults" });
    this._traceEvent("faults.clear");
  }

  injectableFetch() {
    return this.fetch.bind(this);
  }

  async fetch(input, init = {}) {
    return this._call(input, init, false);
  }

  async request(input, init = {}) {
    return this._call(input, init, true);
  }

  async _call(input, init, throwOnExhaustion) {
    const logicalOrdinal = this._logicalOrdinal;
    this._logicalOrdinal += 1;
    const concurrencyGroup = this._activeCalls.size
      ? this._activeConcurrencyGroup
      : this._nextConcurrencyGroup++;
    if (!this._activeCalls.size) this._activeConcurrencyGroup = concurrencyGroup;
    this._activeCalls.add(logicalOrdinal);
    let request;
    let operation;
    try {
      try {
        requireRequestInit(init);
        for (const key of Object.keys(init)) if (!["method", "headers", "body"].includes(key)) throw new TypeError(`init.${key} is not supported`);
        request = normalizeInput(input, init, logicalOrdinal, this._generation);
      } catch (error) {
        const logicalRequestId = `logical-${this._generation}-${String(logicalOrdinal).padStart(6, "0")}`;
        operation = this._journalOperation({
          type: "request",
          logicalOrdinal,
          invocationOrdinal: logicalOrdinal,
          input: replayInput(input),
          method: replayMethod(input, init),
          url: typeof input === "string" ? input : "",
          headers: replayHeaders(input, init),
          body: failedBodyRepresentation(init?.body, error),
          logicalRequestId,
          requestMode: throwOnExhaustion ? "request" : "fetch",
          normalizationFailed: true,
          invalidInit: !init || typeof init !== "object" || Array.isArray(init)
            || ![Object.prototype, null].includes(Object.getPrototypeOf(init)),
          extraInitKeys: init && typeof init === "object" && !Array.isArray(init)
            ? Object.keys(init).filter((key) => !["method", "headers", "body"].includes(key))
            : [],
          outcome: null,
          outcomeOrdinal: null,
          settlementOrdinal: null,
          commitOrdinal: null,
        }, concurrencyGroup);
        if (error instanceof ApiError) {
          const response = oracleError(error.status, error.code, error.detail, logicalRequestId);
          this._recordOutcome(operation, this._responseOutcome(response));
          return response;
        }
        this._recordOutcome(operation, this._errorOutcome(error));
        throw error;
      }
      const fingerprint = operationFingerprint(request);
      const mutating = MUTATION_METHODS.has(request.method);
      if (mutating) {
        const existing = this._reservations.get(request.logicalRequestId);
        if (existing) {
          if (existing.fingerprint !== fingerprint) {
            operation = this._journalOperation(
              this._normalizedRequestOperation("reservationConflict", request, logicalOrdinal, fingerprint, throwOnExhaustion),
              concurrencyGroup,
            );
            const response = oracleError(409, "FND-REST-IDEMPOTENCY", "The logical request ID is reserved for a different request.", request.logicalRequestId, request.url.href);
            this._recordOutcome(operation, this._responseOutcome(response));
            return response;
          }
          operation = this._journalOperation(
            this._normalizedRequestOperation("reservationJoin", request, logicalOrdinal, fingerprint, throwOnExhaustion),
            concurrencyGroup,
          );
          try {
            const response = await existing.promise;
            this._recordOutcome(operation, this._responseOutcome(response));
            return response.clone();
          } catch (error) {
            this._recordOutcome(operation, this._errorOutcome(error));
            throw error;
          }
        }
      }
      operation = this._journalOperation(
        this._normalizedRequestOperation("request", request, logicalOrdinal, fingerprint, throwOnExhaustion),
        concurrencyGroup,
      );
      const promise = this._executeWithRetry(request, fingerprint, throwOnExhaustion);
      if (mutating) this._reservations.set(request.logicalRequestId, { fingerprint, promise });
      try {
        const response = await promise;
        this._recordOutcome(operation, this._responseOutcome(response));
        return response.clone();
      } catch (error) {
        this._recordOutcome(operation, this._errorOutcome(error));
        throw error;
      } finally {
        if (mutating) this._reservations.delete(request.logicalRequestId);
      }
    } finally {
      if (operation) {
        operation.commitOrdinal = request?.commitOrdinal ?? null;
        operation.settlementOrdinal = this._settlementOrdinal;
        this._settlementOrdinal += 1;
      }
      this._activeCalls.delete(logicalOrdinal);
      if (!this._activeCalls.size) this._activeConcurrencyGroup = null;
    }
  }

  async _executeWithRetry(request, fingerprint, throwOnExhaustion) {
    let lastError = null;
    let lastResponse = null;
    for (let attempt = 1; attempt <= this._retry.maxAttempts; attempt += 1) {
      this._traceEvent("request.attempt", {
        logicalRequestId: request.logicalRequestId,
        attempt,
        method: request.method,
        path: `${request.url.pathname}${request.url.search}`,
        fingerprint,
      });
      try {
        const response = await this._attempt(request, fingerprint, attempt);
        lastResponse = response;
        if (RETRYABLE_STATUS.has(response.status) && attempt < this._retry.maxAttempts) {
          const retryAfter = Number(response.headers.get("retry-after-ms") || 0);
          const backoff = Math.min(this._retry.maxDelayMs, Math.max(retryAfter, this._retry.baseDelayMs * 2 ** (attempt - 1)));
          this._clockMs = advancedClock(this._clockMs, backoff);
          this._traceEvent("retry.scheduled", { logicalRequestId: request.logicalRequestId, attempt, delayMs: backoff, status: response.status });
          continue;
        }
        if (RETRYABLE_STATUS.has(response.status) && throwOnExhaustion) throw new TwinRetryExhaustedError(`Retryable HTTP ${response.status} exhausted after ${attempt} attempts.`, response.clone(), attempt);
        return response;
      } catch (error) {
        if (error instanceof ApiError) {
          this._traceEvent("request.response", {
            logicalRequestId: request.logicalRequestId,
            status: error.status,
            errorCode: error.code,
          });
          const response = oracleError(error.status, error.code, error.detail, request.logicalRequestId, request.url.href);
          return response;
        }
        if (error instanceof TwinRetryExhaustedError) throw error;
        lastError = error;
        this._traceEvent("request.error", { logicalRequestId: request.logicalRequestId, attempt, name: error.name, code: error.code || null, message: error.message });
        if (!(error instanceof TwinNetworkError || error instanceof TwinTimeoutError) || attempt >= this._retry.maxAttempts) {
          if (throwOnExhaustion && (error instanceof TwinNetworkError || error instanceof TwinTimeoutError)) {
            const exhausted = new TwinRetryExhaustedError(`Injected request failure exhausted after ${attempt} attempts.`, error, attempt);
            throw exhausted;
          }
          throw error;
        }
        const backoff = Math.min(this._retry.maxDelayMs, this._retry.baseDelayMs * 2 ** (attempt - 1));
        this._clockMs = advancedClock(this._clockMs, backoff);
        this._traceEvent("retry.scheduled", { logicalRequestId: request.logicalRequestId, attempt, delayMs: backoff, error: error.code });
      }
    }
    if (lastResponse) return lastResponse;
    throw lastError || new ProcurementTwinError("retry loop ended without an outcome");
  }

  _consumeFault(request) {
    const fault = this._faults.find((candidate) => faultMatches(candidate, request));
    if (fault) fault.remaining -= 1;
    return fault || null;
  }

  async _attempt(request, fingerprint, attempt) {
    const cached = MUTATION_METHODS.has(request.method) ? this._idempotency.get(request.logicalRequestId) : null;
    if (cached) {
      if (cached.fingerprint !== fingerprint) throw new ApiError(409, "FND-REST-IDEMPOTENCY", "The logical request ID conflicts with a committed request.");
      this._traceEvent("idempotency.hit", { logicalRequestId: request.logicalRequestId, fingerprint });
      return responseFromSnapshot(cached.response);
    }
    const fault = this._consumeFault(request);
    if (fault?.type === "delay") {
      this._clockMs = advancedClock(this._clockMs, fault.delayMs);
      this._traceEvent("fault.delay", { logicalRequestId: request.logicalRequestId, attempt, delayMs: fault.delayMs });
    } else if (fault?.type === "network") {
      this._traceEvent("fault.network", { logicalRequestId: request.logicalRequestId, attempt });
      throw new TwinNetworkError();
    } else if (fault?.type === "timeout") {
      this._clockMs = advancedClock(this._clockMs, fault.delayMs);
      this._traceEvent("fault.timeout", { logicalRequestId: request.logicalRequestId, attempt, delayMs: fault.delayMs });
      throw new TwinTimeoutError();
    } else if (fault?.type === "429" || fault?.type === "503") {
      const status = Number(fault.type);
      this._traceEvent("fault.http", { logicalRequestId: request.logicalRequestId, attempt, status });
      return new TwinResponse(canonicalStringify({
        title: statusText(status),
        status: String(status),
        detail: `Injected deterministic HTTP ${status} fault.`,
        "o:errorCode": `FND-REST-${status}`,
      }), {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-request-id": request.logicalRequestId,
          "retry-after-ms": String(fault.retryAfterMs),
        },
        url: request.url.href,
      });
    } else if (fault?.type === "malformed") {
      this._traceEvent("fault.malformed", { logicalRequestId: request.logicalRequestId, attempt });
      return new TwinResponse('{"items":[', {
        status: fault.status || 200,
        headers: { "content-type": "application/json; charset=utf-8", "x-request-id": request.logicalRequestId },
        url: request.url.href,
        malformed: true,
      });
    }
    const response = this._dispatch(request, fingerprint);
    if (fault?.type === "post-commit-loss") {
      this._traceEvent("fault.post_commit_loss", { logicalRequestId: request.logicalRequestId, attempt });
      throw new TwinNetworkError("The response was lost after the transaction committed.");
    }
    return response;
  }

  _dispatch(request, fingerprint) {
    let route;
    try {
      route = parseRoute(request.url);
      ensureRouteLineage(this._stateReference(), route);
      const query = parseQuery(request.url.searchParams, route.resource);
      if (request.method === "GET" && request.bodyRepresentation.kind !== "none") throw new ApiError(400, "FND-REST-VALIDATION", "GET does not accept a request body.");
      if (request.method === "GET" && !route.collection && ["limit", "offset", "orderBy", "q", "finder"].some((name) => request.url.searchParams.has(name))) {
        throw new ApiError(400, "FND-REST-QUERY", "Record GET supports only fields, expand, and onlyData.");
      }
      if (request.method !== "GET" && request.url.search) throw new ApiError(400, "FND-REST-QUERY", "Mutation routes do not accept query parameters.");
      if (request.method === "GET") return this._read(route, query, request);
      return this._mutate(route, request, fingerprint);
    } catch (error) {
      if (error instanceof ApiError) {
        this._traceEvent("request.response", {
          logicalRequestId: request.logicalRequestId,
          status: error.status,
          errorCode: error.code,
        });
        return oracleError(error.status, error.code, error.detail, request.logicalRequestId, request.url.href);
      }
      throw error;
    }
  }

  _read(route, query, request) {
    if (route.action) throw new ApiError(405, "FND-REST-METHOD", "Actions require POST.");
    const state = this._stateReference();
    const path = routePath({ ...route, identifier: null });
    if (route.collection) {
      const body = envelope(state, route.resource, recordsForRoute(state, route), query, path);
      const response = jsonResponse(body, 200, {
        "x-request-id": request.logicalRequestId,
        "cache-control": "no-store",
      }, request.url.href);
      this._traceEvent("request.response", { logicalRequestId: request.logicalRequestId, status: 200, count: body.count });
      return response;
    }
    const record = findRecord(state, route.resource, route.identifier);
    if (!record) throw new ApiError(404, "FND-REST-RESOURCE", `The ${route.resource} record was not found.`);
    const body = projectRecord(state, route.resource, record, query, path);
    const response = jsonResponse(body, 200, {
      etag: currentEtag(state, route.resource, route.identifier),
      "x-request-id": request.logicalRequestId,
      "cache-control": "no-store",
    }, request.url.href);
    this._traceEvent("request.response", { logicalRequestId: request.logicalRequestId, status: 200, resource: route.resource, identifier: route.identifier });
    return response;
  }

  _mutate(route, request, fingerprint) {
    if (route.identifier && !findRecord(this._stateReference(), route.resource, route.identifier)) {
      throw new ApiError(404, "FND-REST-RESOURCE", `The ${route.resource} record was not found.`);
    }
    if (route.action && !ACTIONS[route.resource]?.[route.action]) throw new ApiError(404, "FND-REST-ACTION", `Unknown action ${route.action} for ${route.resource}.`);
    if (request.method === "POST" && route.action) return this._runTransaction(route, request, fingerprint, (projected, now) => this._action(projected, route, request.body, now));
    if (route.action) throw new ApiError(405, "FND-REST-METHOD", "Actions require POST.");
    if (request.method === "POST" && route.collection) return this._runTransaction(route, request, fingerprint, (projected, now) => this._create(projected, route, request.body, now));
    if ((request.method === "PATCH" || request.method === "DELETE") && route.identifier) {
      requireEtag(this._stateReference(), route, request.headers);
      return this._runTransaction(route, request, fingerprint, (projected, now) => request.method === "PATCH"
        ? this._update(projected, route, request.body, now)
        : this._delete(projected, route, request.body, now));
    }
    throw new ApiError(405, "FND-REST-METHOD", `${request.method} is not supported for this route.`);
  }

  _runTransaction(route, request, fingerprint, handler) {
    if (route.identifier && route.action) requireEtag(this._stateReference(), route, request.headers);
    const projected = projectedState(this._stateReference());
    const commitMs = advancedClock(this._clockMs, 1_000);
    const now = iso(commitMs);
    const result = handler(projected, now);
    validateProjected(projected);
    request.commitOrdinal = this._commitOrdinal;
    this._commitOrdinal += 1;
    this._resources = projected.resources;
    this._counters = projected.counters;
    this._revisions = projected.revisions;
    this._clockMs = commitMs;
    const responseResource = result.resource || route.resource;
    const responseId = result.identifier;
    let response;
    if (result.status === 204) {
      response = new TwinResponse("", {
        status: 204,
        headers: { "x-request-id": request.logicalRequestId, etag: result.etag || "" },
        url: request.url.href,
      });
    } else {
      const record = result.body || findRecord(this._stateReference(), responseResource, responseId);
      const responseRoute = responseResource === route.resource
        ? { ...route, identifier: responseId, action: null, collection: false }
        : {
          topResource: responseResource,
          resource: responseResource,
          identifier: responseId,
          ancestors: [],
          action: null,
          collection: false,
        };
      const responseCollectionPath = routePath({ ...responseRoute, identifier: null });
      const query = { fields: null, expand: [], onlyData: false };
      const body = record && responseId ? projectRecord(this._stateReference(), responseResource, record, query, responseCollectionPath) : clone(record);
      response = jsonResponse(body, result.status || 200, {
        "x-request-id": request.logicalRequestId,
        etag: responseId ? currentEtag(this._stateReference(), responseResource, responseId) : "",
        location: responseId ? `${HOST}${routePath(responseRoute)}` : "",
        "cache-control": "no-store",
      }, request.url.href);
    }
    this._idempotency.set(request.logicalRequestId, { fingerprint, response: responseSnapshot(response) });
    this._traceEvent("transaction.commit", {
      logicalRequestId: request.logicalRequestId,
      method: request.method,
      resource: responseResource,
      identifier: responseId || null,
      status: response.status,
      commitOrdinal: request.commitOrdinal,
      stateDigest: this.stateDigest(),
    });
    return response;
  }

  _create(projected, route, body, now) {
    if (route.resource === "requisitions") return this._createRequisition(projected, body, now);
    if (route.resource === "requisitionLines" && route.ancestors.at(-1)?.resource === "requisitions") return this._createRequisitionLine(projected, route.ancestors.at(-1).identifier, body, now);
    if (route.resource === "suppliers") return this._createSupplier(projected, body, now);
    if (route.resource === "supplierSites") return this._createSupplierSite(projected, body, now, route.ancestors.at(-1)?.identifier || null);
    throw new ApiError(405, "FND-REST-METHOD", `POST is not supported for ${route.resource}; use a documented workflow action.`);
  }

  _createSupplier(projected, body, now) {
    requireExactKeys(body, ["SupplierNumber", "Supplier", "CountryCode", "CurrencyCode", "Email", "Phone", "Status"], ["SupplierNumber", "Supplier", "CountryCode", "CurrencyCode"]);
    const number = requireText(body.SupplierNumber, "body.SupplierNumber", 40);
    if (projected.resources.suppliers.some((item) => item.SupplierNumber === number)) throw new ApiError(409, "FND-REST-CONFLICT", "SupplierNumber already exists.");
    const email = "Email" in body
      ? requireText(body.Email, "body.Email", 254)
      : `orders-${projected.counters.suppliers}@supplier.example`;
    if (!email.endsWith(".example")) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier Email must use .example.");
    const phone = "Phone" in body
      ? body.Phone
      : `+1-202-555-01${String(projected.counters.suppliers % 100).padStart(2, "0")}`;
    if (!/^\+1-202-555-01\d{2}$/.test(phone)) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier Phone must use the reserved +1-202-555-01xx range.");
    if ("Status" in body) validateTypedValue(body.Status, TENANT_SCHEMA.resources.suppliers.fields.Status, "body.Status");
    const identifier = newIdentifier(this._seed, "suppliers", number);
    if (body.CurrencyCode !== "USD") throw new ApiError(400, "FND-REST-VALIDATION", "Only fixture currency USD is supported.");
    addRecord(projected, "suppliers", {
      SupplierId: identifier,
      SupplierNumber: number,
      Supplier: requireText(body.Supplier, "body.Supplier", 200),
      Status: "Status" in body ? body.Status : "Active",
      CountryCode: requireText(body.CountryCode, "body.CountryCode", 2),
      CurrencyCode: requireText(body.CurrencyCode, "body.CurrencyCode", 3),
      Email: email,
      Phone: phone,
      CreationDate: now,
      LastUpdateDate: now,
    });
    projected.counters.suppliers += 1;
    return { resource: "suppliers", identifier, status: 201 };
  }

  _createSupplierSite(projected, body, now, parentSupplierId = null) {
    requireExactKeys(body, ["SupplierId", "SiteCode", "ProcurementBUId", "PurchasingSiteFlag", "PaySiteFlag", "CurrencyCode", "Address", "Status"], ["SupplierId", "SiteCode", "ProcurementBUId", "CurrencyCode", "Address"]);
    const supplier = requireLookup(projected, "suppliers", body.SupplierId, "body.SupplierId");
    if (parentSupplierId && supplier.SupplierId !== parentSupplierId) throw new ApiError(400, "FND-REST-REFERENCE", "body.SupplierId must match the requested supplier parent.");
    const bu = requireLookup(projected, "businessUnits", body.ProcurementBUId, "body.ProcurementBUId");
    const siteCode = requireText(body.SiteCode, "body.SiteCode", 80);
    if (projected.resources.supplierSites.some((item) => item.SiteCode === siteCode)) throw new ApiError(409, "FND-REST-CONFLICT", "SiteCode already exists.");
    const identifier = newIdentifier(this._seed, "supplierSites", siteCode);
    if (body.CurrencyCode !== supplier.CurrencyCode) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier site currency must match its supplier.");
    for (const name of ["PurchasingSiteFlag", "PaySiteFlag", "Status"]) {
      if (name in body) validateTypedValue(body[name], TENANT_SCHEMA.resources.supplierSites.fields[name], `body.${name}`);
    }
    addRecord(projected, "supplierSites", {
      SupplierSiteId: identifier,
      SupplierId: supplier.SupplierId,
      SupplierNumber: supplier.SupplierNumber,
      SupplierName: supplier.Supplier,
      SiteCode: siteCode,
      ProcurementBUId: bu.BusinessUnitId,
      ProcurementBU: bu.BusinessUnitName,
      PurchasingSiteFlag: "PurchasingSiteFlag" in body ? body.PurchasingSiteFlag : true,
      PaySiteFlag: "PaySiteFlag" in body ? body.PaySiteFlag : false,
      CurrencyCode: requireText(body.CurrencyCode, "body.CurrencyCode", 3),
      Address: requireText(body.Address, "body.Address", 300),
      Status: "Status" in body ? body.Status : "Active",
      CreationDate: now,
      LastUpdateDate: now,
    });
    projected.counters.supplierSites += 1;
    return { resource: "supplierSites", identifier, status: 201 };
  }

  _validateRequisitionLineInput(projected, line, path) {
    requireExactKeys(line, ["ItemNumber", "ItemDescription", "CategoryCode", "Quantity", "UOMCode", "UnitPrice", "SupplierId", "SupplierSiteId", "DeliverToLocationId", "NeedByDate"], ["ItemNumber", "ItemDescription", "CategoryCode", "Quantity", "UOMCode", "UnitPrice", "SupplierId", "SupplierSiteId", "DeliverToLocationId", "NeedByDate"], path);
    const supplier = requireLookup(projected, "suppliers", line.SupplierId, `${path}.SupplierId`);
    const site = requireLookup(projected, "supplierSites", line.SupplierSiteId, `${path}.SupplierSiteId`);
    if (site.SupplierId !== supplier.SupplierId || site.Status !== "Active" || supplier.Status !== "Active") throw new ApiError(400, "FND-REST-REFERENCE", `${path} supplier and active site are inconsistent.`);
    const location = requireLookup(projected, "deliverToLocations", line.DeliverToLocationId, `${path}.DeliverToLocationId`);
    decimalParts(line.Quantity, 3, `${path}.Quantity`);
    if (decimalParts(line.Quantity, 3) <= 0n) throw new ApiError(400, "FND-REST-VALIDATION", `${path}.Quantity must be positive.`);
    decimalParts(line.UnitPrice, 2, `${path}.UnitPrice`);
    parseDate(line.NeedByDate, `${path}.NeedByDate`);
    requireText(line.ItemNumber, `${path}.ItemNumber`, 80);
    requireText(line.ItemDescription, `${path}.ItemDescription`, 300);
    requireText(line.CategoryCode, `${path}.CategoryCode`, 80);
    requireText(line.UOMCode, `${path}.UOMCode`, 8);
    return { supplier, site, location };
  }

  _createRequisition(projected, body, now) {
    requireExactKeys(body, ["Description", "BusinessUnitId", "RequesterId", "CurrencyCode", "Justification", "lines"], ["Description", "BusinessUnitId", "RequesterId", "CurrencyCode", "lines"]);
    const bu = requireLookup(projected, "businessUnits", body.BusinessUnitId, "body.BusinessUnitId");
    const requester = requireLookup(projected, "procurementAgents", body.RequesterId, "body.RequesterId");
    if (!requester.ActiveFlag || requester.BusinessUnitId !== bu.BusinessUnitId) throw new ApiError(400, "FND-REST-REFERENCE", "Requester must be an active procurement persona in the requisition business unit.");
    if (body.CurrencyCode !== "USD") throw new ApiError(400, "FND-REST-VALIDATION", "Only fixture currency USD is supported.");
    if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100) throw new ApiError(400, "FND-REST-VALIDATION", "body.lines must contain 1 through 100 lines.");
    body.lines.forEach((line, index) => {
      const { location } = this._validateRequisitionLineInput(projected, line, `body.lines[${index}]`);
      const organization = findRecord(projected, "inventoryOrganizations", location.InventoryOrganizationId);
      if (organization.BusinessUnitId !== bu.BusinessUnitId) throw new ApiError(400, "FND-REST-REFERENCE", `body.lines[${index}] deliver-to organization must belong to the requisition business unit.`);
    });
    const number = nextDocument(projected, "requisitions", "REQ-MG-2026-");
    const identifier = newIdentifier(this._seed, "requisitions", number);
    let totalMinor = 0;
    body.lines.forEach((line, index) => {
      const lineIdentifier = newIdentifier(this._seed, "requisitionLines", `${number}-${index + 1}`);
      const lineAmountMinor = amountMinor(line.Quantity, line.UnitPrice, `body.lines[${index}]`);
      totalMinor = addMinor(totalMinor, lineAmountMinor, "body total");
      const supplier = findRecord(projected, "suppliers", line.SupplierId);
      addRecord(projected, "requisitionLines", {
        RequisitionLineId: lineIdentifier,
        RequisitionHeaderId: identifier,
        LineNumber: index + 1,
        ItemNumber: line.ItemNumber,
        ItemDescription: line.ItemDescription,
        CategoryCode: line.CategoryCode,
        Quantity: line.Quantity,
        OrderedQuantity: "0.000",
        OpenQuantity: line.Quantity,
        UOMCode: line.UOMCode,
        UnitPrice: line.UnitPrice,
        LineAmount: scaledDecimal(BigInt(lineAmountMinor), 2),
        LineAmountMinor: lineAmountMinor,
        SupplierId: line.SupplierId,
        SupplierName: supplier.Supplier,
        SupplierSiteId: line.SupplierSiteId,
        DeliverToLocationId: line.DeliverToLocationId,
        NeedByDate: parseDate(line.NeedByDate, `body.lines[${index}].NeedByDate`),
        Status: "Draft",
        CreationDate: now,
        LastUpdateDate: now,
      });
    });
    addRecord(projected, "requisitions", {
      RequisitionHeaderId: identifier,
      RequisitionNumber: number,
      Description: requireText(body.Description, "body.Description", 240),
      BusinessUnitId: bu.BusinessUnitId,
      BusinessUnit: bu.BusinessUnitName,
      RequesterId: requester.ProcurementAgentId,
      Requester: requester.DisplayName,
      CurrencyCode: "USD",
      Status: "Draft",
      Justification: body.Justification == null ? null : requireText(body.Justification, "body.Justification", 500),
      TotalAmount: scaledDecimal(BigInt(totalMinor), 2),
      TotalAmountMinor: totalMinor,
      CreationDate: now,
      SubmittedDate: null,
      ApprovalDate: null,
      LastUpdateDate: now,
    });
    appendHistory(projected, this._seed, "Requisition", identifier, number, "Created", null, "Draft", requester, null, now);
    return { resource: "requisitions", identifier, status: 201 };
  }

  _createRequisitionLine(projected, headerId, body, now) {
    const header = findRecord(projected, "requisitions", headerId);
    if (!header || header.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Lines may be added only to a Draft requisition.");
    const { supplier, location } = this._validateRequisitionLineInput(projected, body, "body");
    const organization = findRecord(projected, "inventoryOrganizations", location.InventoryOrganizationId);
    if (organization.BusinessUnitId !== header.BusinessUnitId) throw new ApiError(400, "FND-REST-REFERENCE", "Deliver-to organization must belong to the requisition business unit.");
    const existing = projected.resources.requisitionLines.filter((line) => line.RequisitionHeaderId === headerId);
    const lineNumber = Math.max(0, ...existing.map((line) => line.LineNumber)) + 1;
    const identifier = newIdentifier(this._seed, "requisitionLines", `${header.RequisitionNumber}-${lineNumber}`);
    const lineAmountMinor = amountMinor(body.Quantity, body.UnitPrice, "body");
    addRecord(projected, "requisitionLines", {
      RequisitionLineId: identifier,
      RequisitionHeaderId: headerId,
      LineNumber: lineNumber,
      ItemNumber: body.ItemNumber,
      ItemDescription: body.ItemDescription,
      CategoryCode: body.CategoryCode,
      Quantity: body.Quantity,
      OrderedQuantity: "0.000",
      OpenQuantity: body.Quantity,
      UOMCode: body.UOMCode,
      UnitPrice: body.UnitPrice,
      LineAmount: scaledDecimal(BigInt(lineAmountMinor), 2),
      LineAmountMinor: lineAmountMinor,
      SupplierId: body.SupplierId,
      SupplierName: supplier.Supplier,
      SupplierSiteId: body.SupplierSiteId,
      DeliverToLocationId: body.DeliverToLocationId,
      NeedByDate: parseDate(body.NeedByDate, "body.NeedByDate"),
      Status: "Draft",
      CreationDate: now,
      LastUpdateDate: now,
    });
    header.LastUpdateDate = now;
    updateHeaderTotals(projected, "requisitions", headerId);
    touch(projected, "requisitions", headerId);
    return { resource: "requisitionLines", identifier, status: 201 };
  }

  _update(projected, route, body, now) {
    requirePlainObject(body, "body");
    if (!Object.keys(body).length) throw new ApiError(400, "FND-REST-VALIDATION", "PATCH body may not be empty.");
    if (route.resource === "suppliers") {
      const record = findRecord(projected, "suppliers", route.identifier);
      requireExactKeys(body, ["Supplier", "Status", "CountryCode", "CurrencyCode", "Email", "Phone"]);
      if (record.Status === "Inactive") throw new ApiError(409, "FND-REST-STATE", "Inactive suppliers are read-only.");
      for (const [name, value] of Object.entries(body)) {
        if (["Supplier", "CountryCode", "CurrencyCode"].includes(name)) requireText(value, `body.${name}`);
        if (name === "CurrencyCode" && value !== "USD") throw new ApiError(400, "FND-REST-VALIDATION", "Only fixture currency USD is supported.");
        if (name === "Email" && (typeof value !== "string" || !value.endsWith(".example"))) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier Email must use .example.");
        if (name === "Phone" && (typeof value !== "string" || !/^\+1-202-555-01\d{2}$/.test(value))) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier Phone must use the reserved +1-202-555-01xx range.");
        record[name] = value;
      }
      record.LastUpdateDate = now;
      touch(projected, "suppliers", route.identifier);
      return { identifier: route.identifier, status: 200 };
    }
    if (route.resource === "supplierSites") {
      const record = findRecord(projected, "supplierSites", route.identifier);
      requireExactKeys(body, ["PurchasingSiteFlag", "PaySiteFlag", "CurrencyCode", "Address", "Status"]);
      if (record.Status === "Inactive") throw new ApiError(409, "FND-REST-STATE", "Inactive supplier sites are read-only.");
      if ("CurrencyCode" in body && body.CurrencyCode !== findRecord(projected, "suppliers", record.SupplierId).CurrencyCode) throw new ApiError(400, "FND-REST-VALIDATION", "Supplier site currency must match its supplier.");
      for (const [name, value] of Object.entries(body)) record[name] = value;
      record.LastUpdateDate = now;
      touch(projected, "supplierSites", route.identifier);
      return { identifier: route.identifier, status: 200 };
    }
    if (route.resource === "requisitions") {
      const record = findRecord(projected, "requisitions", route.identifier);
      if (record.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only Draft requisitions may be edited.");
      requireExactKeys(body, ["Description", "Justification"]);
      if ("Description" in body) record.Description = requireText(body.Description, "body.Description", 240);
      if ("Justification" in body) record.Justification = body.Justification === null ? null : requireText(body.Justification, "body.Justification", 500);
      record.LastUpdateDate = now;
      touch(projected, "requisitions", route.identifier);
      return { identifier: route.identifier, status: 200 };
    }
    if (route.resource === "requisitionLines") {
      const line = findRecord(projected, "requisitionLines", route.identifier);
      const header = findRecord(projected, "requisitions", line.RequisitionHeaderId);
      if (header.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only Draft requisition lines may be edited.");
      const merged = {
        ItemNumber: line.ItemNumber, ItemDescription: line.ItemDescription, CategoryCode: line.CategoryCode,
        Quantity: line.Quantity, UOMCode: line.UOMCode, UnitPrice: line.UnitPrice,
        SupplierId: line.SupplierId, SupplierSiteId: line.SupplierSiteId,
        DeliverToLocationId: line.DeliverToLocationId, NeedByDate: line.NeedByDate,
        ...body,
      };
      requireExactKeys(body, Object.keys(merged));
      const { supplier } = this._validateRequisitionLineInput(projected, merged, "body");
      Object.assign(line, merged, {
        SupplierName: supplier.Supplier,
        OpenQuantity: merged.Quantity,
        LineAmountMinor: amountMinor(merged.Quantity, merged.UnitPrice, "body"),
        LastUpdateDate: now,
      });
      line.LineAmount = scaledDecimal(BigInt(line.LineAmountMinor), 2);
      updateHeaderTotals(projected, "requisitions", header.RequisitionHeaderId);
      header.LastUpdateDate = now;
      touch(projected, "requisitionLines", route.identifier);
      touch(projected, "requisitions", header.RequisitionHeaderId);
      return { identifier: route.identifier, status: 200 };
    }
    throw new ApiError(405, "FND-REST-METHOD", `PATCH is not supported for ${route.resource}.`);
  }

  _delete(projected, route, body, now) {
    if (body !== null) throw new ApiError(400, "FND-REST-VALIDATION", "DELETE does not accept a body.");
    if (route.resource === "suppliers") {
      if (projected.resources.supplierSites.some((site) => site.SupplierId === route.identifier)
        || projected.resources.requisitionLines.some((line) => line.SupplierId === route.identifier)) {
        throw new ApiError(409, "FND-REST-REFERENCE", "Supplier is referenced and cannot be deleted.");
      }
      removeRecord(projected, "suppliers", route.identifier);
      return { identifier: null, status: 204 };
    }
    if (route.resource === "supplierSites") {
      if (projected.resources.requisitionLines.some((line) => line.SupplierSiteId === route.identifier)) throw new ApiError(409, "FND-REST-REFERENCE", "Supplier site is referenced and cannot be deleted.");
      removeRecord(projected, "supplierSites", route.identifier);
      return { identifier: null, status: 204 };
    }
    if (route.resource === "requisitionLines") {
      const line = findRecord(projected, "requisitionLines", route.identifier);
      const header = findRecord(projected, "requisitions", line.RequisitionHeaderId);
      if (header.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only Draft requisition lines may be deleted.");
      const siblings = projected.resources.requisitionLines.filter((item) => item.RequisitionHeaderId === header.RequisitionHeaderId);
      if (siblings.length === 1) throw new ApiError(409, "FND-REST-INTEGRITY", "A requisition must retain at least one line.");
      removeRecord(projected, "requisitionLines", route.identifier);
      updateHeaderTotals(projected, "requisitions", header.RequisitionHeaderId);
      header.LastUpdateDate = now;
      touch(projected, "requisitions", header.RequisitionHeaderId);
      return { identifier: null, status: 204 };
    }
    if (route.resource === "requisitions") {
      const header = findRecord(projected, "requisitions", route.identifier);
      if (header.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only Draft requisitions may be deleted.");
      for (const line of projected.resources.requisitionLines.filter((item) => item.RequisitionHeaderId === route.identifier)) removeRecord(projected, "requisitionLines", line.RequisitionLineId);
      for (const history of projected.resources.documentHistory.filter((item) => item.DocumentId === route.identifier)) removeRecord(projected, "documentHistory", history.HistoryId);
      removeRecord(projected, "requisitions", route.identifier);
      return { identifier: null, status: 204 };
    }
    throw new ApiError(405, "FND-REST-METHOD", `DELETE is not supported for ${route.resource}.`);
  }

  _action(projected, route, body, now) {
    const definition = ACTIONS[route.resource]?.[route.action];
    if (!definition) throw new ApiError(404, "FND-REST-ACTION", `Unknown action ${route.action} for ${route.resource}.`);
    if (route.resource === "requisitions") return this._requisitionAction(projected, route.identifier, route.action, body, now);
    if (route.resource === "purchaseOrders") return this._purchaseOrderAction(projected, route.identifier, route.action, body, now);
    if (route.resource === "receipts" && route.action === "return") return this._returnReceipt(projected, route.identifier, body, now);
    throw new ApiError(404, "FND-REST-ACTION", "The action is not implemented.");
  }

  _requisitionAction(projected, identifier, action, body, now) {
    const header = findRecord(projected, "requisitions", identifier);
    const lines = projected.resources.requisitionLines.filter((line) => line.RequisitionHeaderId === identifier);
    const requester = findRecord(projected, "procurementAgents", header.RequesterId);
    if (action === "submit") {
      requireExactKeys(body ?? {}, []);
      if (header.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only a Draft requisition may be submitted.");
      if (!lines.length || header.TotalAmountMinor <= 0) throw new ApiError(409, "FND-REST-INTEGRITY", "A submitted requisition requires valid positive lines.");
      const prior = header.Status;
      requireLifecycleTransition("requisitions", prior, "Pending Approval");
      const assignee = approvalAssignee(projected, header.BusinessUnitId);
      header.Status = "Pending Approval"; header.SubmittedDate = now; header.LastUpdateDate = now;
      for (const line of lines) { line.Status = "Pending Approval"; line.LastUpdateDate = now; touch(projected, "requisitionLines", line.RequisitionLineId); }
      assignApproval(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, 1, assignee, now);
      appendHistory(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, "Submitted", prior, "Pending Approval", requester, null, now);
      touch(projected, "requisitions", identifier);
      return { identifier, status: 200 };
    }
    if (action === "withdraw") {
      requireExactKeys(body ?? {}, ["Comment"]);
      if (header.Status !== "Pending Approval") throw new ApiError(409, "FND-REST-STATE", "Only a Pending Approval requisition may be withdrawn.");
      const prior = header.Status;
      requireLifecycleTransition("requisitions", prior, "Withdrawn");
      if (body && "Comment" in body) requireText(body.Comment, "body.Comment", 500);
      const task = activeApproval(projected, identifier);
      if (task) { task.Status = "Canceled"; task.CompletedDate = now; task.Comment = body?.Comment ?? "Withdrawn by requester."; touch(projected, "approvalTasks", task.ApprovalTaskId); }
      header.Status = "Withdrawn"; header.LastUpdateDate = now;
      for (const line of lines) { line.Status = "Withdrawn"; line.LastUpdateDate = now; touch(projected, "requisitionLines", line.RequisitionLineId); }
      appendHistory(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, "Withdrawn", prior, "Withdrawn", requester, body?.Comment ?? null, now);
      touch(projected, "requisitions", identifier);
      return { identifier, status: 200 };
    }
    if (action === "approve" || action === "reject") {
      requireExactKeys(body, ["ActorId", "Comment"], action === "reject" ? ["ActorId", "Comment"] : ["ActorId"]);
      if (header.Status !== "Pending Approval") throw new ApiError(409, "FND-REST-STATE", `Only a Pending Approval requisition may be ${action}d.`);
      const prior = header.Status;
      if ("Comment" in body) requireText(body.Comment, "body.Comment", 500);
      const actor = requireLookup(projected, "procurementAgents", body.ActorId, "body.ActorId");
      const task = activeApproval(projected, identifier);
      if (!task || task.AssigneeId !== actor.ProcurementAgentId) throw new ApiError(409, "FND-REST-APPROVAL", "ActorId is not the currently assigned simulated approver.");
      task.Status = action === "approve" ? "Approved" : "Rejected";
      task.CompletedDate = now; task.Comment = body.Comment ?? null; touch(projected, "approvalTasks", task.ApprovalTaskId);
      if (action === "reject") {
        requireLifecycleTransition("requisitions", prior, "Rejected");
        header.Status = "Rejected"; header.LastUpdateDate = now;
        for (const line of lines) { line.Status = "Rejected"; line.LastUpdateDate = now; touch(projected, "requisitionLines", line.RequisitionLineId); }
        appendHistory(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, "Rejected", prior, "Rejected", actor, body.Comment, now);
      } else if (header.TotalAmountMinor > TENANT_SCHEMA.approvalPolicy.highValueThresholdMinor && task.TaskOrder === 1) {
        requireLifecycleTransition("requisitions", prior, "Pending Approval");
        const manager = projected.resources.procurementAgents.find((agent) => agent.Role === "Procurement Manager" && agent.ActiveFlag);
        assignApproval(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, 2, manager, now);
        header.LastUpdateDate = now;
        for (const line of lines) { line.LastUpdateDate = now; touch(projected, "requisitionLines", line.RequisitionLineId); }
        appendHistory(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, "Approval step 1", prior, "Pending Approval", actor, body.Comment ?? null, now);
      } else {
        requireLifecycleTransition("requisitions", prior, "Approved");
        header.Status = "Approved"; header.ApprovalDate = now; header.LastUpdateDate = now;
        for (const line of lines) { line.Status = "Approved"; line.LastUpdateDate = now; touch(projected, "requisitionLines", line.RequisitionLineId); }
        appendHistory(projected, this._seed, "Requisition", identifier, header.RequisitionNumber, "Approved", prior, "Approved", actor, body.Comment ?? null, now);
      }
      touch(projected, "requisitions", identifier);
      return { identifier, status: 200 };
    }
    if (action === "createPurchaseOrder") return this._createPurchaseOrder(projected, header, body ?? {}, now);
    throw new ApiError(404, "FND-REST-ACTION", `Unknown requisition action ${action}.`);
  }

  _createPurchaseOrder(projected, requisition, body, now) {
    requireExactKeys(body, ["lines", "ProcurementAgentId"]);
    if (!["Approved", "Partially Ordered"].includes(requisition.Status)) throw new ApiError(409, "FND-REST-STATE", "Purchase orders may be created only from approved requisition lines.");
    const allLines = projected.resources.requisitionLines.filter((line) => line.RequisitionHeaderId === requisition.RequisitionHeaderId);
    let selections;
    if (body.lines === undefined) selections = allLines.filter((line) => decimalParts(line.OpenQuantity, 3) > 0n).map((line) => ({ RequisitionLineId: line.RequisitionLineId, Quantity: line.OpenQuantity }));
    else {
      if (!Array.isArray(body.lines) || !body.lines.length) throw new ApiError(400, "FND-REST-VALIDATION", "body.lines must be a non-empty array.");
      body.lines.forEach((item, index) => requireExactKeys(item, ["RequisitionLineId", "Quantity"], ["RequisitionLineId"], `body.lines[${index}]`));
      ensureNoDuplicateIds(body.lines, "RequisitionLineId", "body.lines");
      selections = body.lines.map((selection, index) => {
        const line = allLines.find((item) => item.RequisitionLineId === requireId(selection.RequisitionLineId, `body.lines[${index}].RequisitionLineId`));
        if (!line) throw new ApiError(400, "FND-REST-REFERENCE", "A selected requisition line does not belong to this requisition.");
        if (!["Approved", "Partially Ordered"].includes(line.Status)) throw new ApiError(409, "FND-REST-STATE", "A selected requisition line is not approved and open for ordering.");
        const selectedQuantity = "Quantity" in selection ? selection.Quantity : line.OpenQuantity;
        decimalParts(selectedQuantity, 3, `body.lines[${index}].Quantity`);
        if (decimalParts(selectedQuantity, 3) <= 0n || decimalParts(selectedQuantity, 3) > decimalParts(line.OpenQuantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "Selected quantity exceeds the requisition line open quantity.");
        return { RequisitionLineId: line.RequisitionLineId, Quantity: selectedQuantity };
      });
    }
    if (!selections.length) throw new ApiError(409, "FND-REST-INTEGRITY", "No open requisition quantity remains.");
    const selectedLines = selections.map((selection) => allLines.find((line) => line.RequisitionLineId === selection.RequisitionLineId));
    if (new Set(selectedLines.map((line) => line.SupplierId)).size !== 1 || new Set(selectedLines.map((line) => line.SupplierSiteId)).size !== 1) throw new ApiError(409, "FND-REST-INTEGRITY", "One purchase order requires a single supplier and supplier site.");
    const supplier = findRecord(projected, "suppliers", selectedLines[0].SupplierId);
    const site = findRecord(projected, "supplierSites", selectedLines[0].SupplierSiteId);
    if (site.SupplierId !== supplier.SupplierId
      || supplier.Status !== "Active"
      || site.Status !== "Active"
      || !site.PurchasingSiteFlag
      || site.ProcurementBUId !== requisition.BusinessUnitId
      || supplier.CurrencyCode !== requisition.CurrencyCode
      || site.CurrencyCode !== requisition.CurrencyCode) {
      throw new ApiError(409, "FND-REST-INTEGRITY", "Supplier, purchasing site, business unit, and currency must be active and consistent for one purchase order.");
    }
    const agent = "ProcurementAgentId" in body
      ? requireLookup(projected, "procurementAgents", body.ProcurementAgentId, "body.ProcurementAgentId")
      : approvalAssignee(projected, requisition.BusinessUnitId);
    if (!agent.ActiveFlag || agent.BusinessUnitId !== requisition.BusinessUnitId) throw new ApiError(400, "FND-REST-REFERENCE", "Procurement agent must be active in the purchase order business unit.");
    const number = nextDocument(projected, "purchaseOrders", "PO-MG-2026-");
    const poId = newIdentifier(this._seed, "purchaseOrders", number);
    let totalMinor = 0;
    let orderedMilli = 0n;
    selections.forEach((selection, index) => {
      const reqLine = allLines.find((line) => line.RequisitionLineId === selection.RequisitionLineId);
      const poLineId = newIdentifier(this._seed, "purchaseOrderLines", `${number}-${index + 1}`);
      const scheduleId = newIdentifier(this._seed, "purchaseOrderSchedules", `${number}-${index + 1}-1`);
      const amount = amountMinor(selection.Quantity, reqLine.UnitPrice, `body.lines[${index}]`);
      totalMinor = addMinor(totalMinor, amount, "purchase order total");
      orderedMilli += decimalParts(selection.Quantity, 3);
      addRecord(projected, "purchaseOrderLines", {
        POLineId: poLineId, POHeaderId: poId, RequisitionHeaderId: requisition.RequisitionHeaderId,
        RequisitionLineId: reqLine.RequisitionLineId, LineNumber: index + 1,
        ItemNumber: reqLine.ItemNumber, ItemDescription: reqLine.ItemDescription, CategoryCode: reqLine.CategoryCode,
        OrderedQuantity: selection.Quantity, ReceivedQuantity: "0.000", ReturnedQuantity: "0.000",
        NetReceivedQuantity: "0.000", OpenQuantity: selection.Quantity, UOMCode: reqLine.UOMCode,
        UnitPrice: reqLine.UnitPrice, LineAmount: scaledDecimal(BigInt(amount), 2), LineAmountMinor: amount,
        Status: "Draft", CreationDate: now, LastUpdateDate: now,
      });
      const location = findRecord(projected, "deliverToLocations", reqLine.DeliverToLocationId);
      addRecord(projected, "purchaseOrderSchedules", {
        ScheduleId: scheduleId, POHeaderId: poId, POLineId: poLineId, ShipmentNumber: 1,
        Quantity: selection.Quantity, ReceivedQuantity: "0.000", ReturnedQuantity: "0.000", OpenQuantity: selection.Quantity,
        DeliverToLocationId: location.DeliverToLocationId, InventoryOrganizationId: location.InventoryOrganizationId,
        NeedByDate: reqLine.NeedByDate, Status: "Draft", CreationDate: now, LastUpdateDate: now,
      });
      addRecord(projected, "purchaseOrderDistributions", {
        DistributionId: newIdentifier(this._seed, "purchaseOrderDistributions", `${number}-${index + 1}-1-1`),
        POHeaderId: poId, POLineId: poLineId, ScheduleId: scheduleId, DistributionNumber: 1,
        Quantity: selection.Quantity, Amount: scaledDecimal(BigInt(amount), 2), AmountMinor: amount,
        BusinessUnitId: requisition.BusinessUnitId, ChargeAccount: `01-4199-${String(200 + index).padStart(3, "0")}-000`,
      });
      addRecord(projected, "receivingReceiptRequests", {
        ReceiptRequestId: newIdentifier(this._seed, "receivingReceiptRequests", scheduleId),
        POHeaderId: poId, OrderNumber: number, POLineId: poLineId, ScheduleId: scheduleId, ItemNumber: reqLine.ItemNumber,
        SupplierId: supplier.SupplierId, SupplierName: supplier.Supplier,
        InventoryOrganizationId: location.InventoryOrganizationId, DeliverToLocationId: location.DeliverToLocationId,
        RequestedQuantity: selection.Quantity, ReceivedQuantity: "0.000", OpenQuantity: selection.Quantity,
        UOMCode: reqLine.UOMCode, NeedByDate: reqLine.NeedByDate, Status: "Not Ready",
        CreationDate: now, LastUpdateDate: now,
      });
      reqLine.OrderedQuantity = scaledDecimal(decimalParts(reqLine.OrderedQuantity, 3) + decimalParts(selection.Quantity, 3), 3);
      reqLine.OpenQuantity = scaledDecimal(decimalParts(reqLine.Quantity, 3) - decimalParts(reqLine.OrderedQuantity, 3), 3);
      reqLine.Status = decimalParts(reqLine.OpenQuantity, 3) === 0n ? "Ordered" : "Partially Ordered";
      reqLine.LastUpdateDate = now;
      touch(projected, "requisitionLines", reqLine.RequisitionLineId);
    });
    const bu = findRecord(projected, "businessUnits", requisition.BusinessUnitId);
    addRecord(projected, "purchaseOrders", {
      POHeaderId: poId, OrderNumber: number, Description: `Purchase order for ${requisition.RequisitionNumber}`,
      SupplierId: supplier.SupplierId, SupplierName: supplier.Supplier, SupplierSiteId: site.SupplierSiteId,
      ProcurementBUId: bu.BusinessUnitId, ProcurementBU: bu.BusinessUnitName,
      ProcurementAgentId: agent.ProcurementAgentId, ProcurementAgent: agent.DisplayName,
      CurrencyCode: requisition.CurrencyCode, Status: "Draft", DocumentStyle: "Standard Purchase Order",
      TotalAmount: scaledDecimal(BigInt(totalMinor), 2), TotalAmountMinor: totalMinor,
      OrderedQuantity: scaledDecimal(orderedMilli, 3), ReceivedQuantity: "0.000", ReturnedQuantity: "0.000",
      OpenQuantity: scaledDecimal(orderedMilli, 3), CreationDate: now, SubmittedDate: null,
      ApprovalDate: null, ClosedDate: null, LastUpdateDate: now,
    });
    const priorRequisitionStatus = requisition.Status;
    requisition.Status = allLines.every((line) => decimalParts(line.OpenQuantity, 3) === 0n) ? "Ordered" : "Partially Ordered";
    requireLifecycleTransition("requisitions", priorRequisitionStatus, requisition.Status);
    requisition.LastUpdateDate = now;
    touch(projected, "requisitions", requisition.RequisitionHeaderId);
    appendHistory(projected, this._seed, "Purchase Order", poId, number, "Created from requisition", null, "Draft", agent, requisition.RequisitionNumber, now);
    appendHistory(projected, this._seed, "Requisition", requisition.RequisitionHeaderId, requisition.RequisitionNumber, "Purchase order created", priorRequisitionStatus, requisition.Status, agent, number, now);
    return { resource: "purchaseOrders", identifier: poId, status: 201 };
  }

  _purchaseOrderAction(projected, identifier, action, body, now) {
    const po = findRecord(projected, "purchaseOrders", identifier);
    const lines = projected.resources.purchaseOrderLines.filter((line) => line.POHeaderId === identifier);
    const actor = findRecord(projected, "procurementAgents", po.ProcurementAgentId);
    if (action === "submit") {
      requireExactKeys(body ?? {}, []);
      if (po.Status !== "Draft") throw new ApiError(409, "FND-REST-STATE", "Only a Draft purchase order may be submitted.");
      if (!lines.length || po.TotalAmountMinor <= 0) throw new ApiError(409, "FND-REST-INTEGRITY", "A purchase order requires valid positive lines.");
      const prior = po.Status;
      requireLifecycleTransition("purchaseOrders", prior, "Pending Approval");
      po.Status = "Pending Approval"; po.SubmittedDate = now; po.LastUpdateDate = now;
      for (const line of lines) { line.Status = "Pending Approval"; line.LastUpdateDate = now; touch(projected, "purchaseOrderLines", line.POLineId); }
      const schedules = projected.resources.purchaseOrderSchedules.filter((item) => item.POHeaderId === identifier);
      for (const schedule of schedules) { schedule.Status = "Pending Approval"; schedule.LastUpdateDate = now; touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); }
      for (const request of projected.resources.receivingReceiptRequests.filter((item) => item.POHeaderId === identifier)) { request.Status = "On Hold"; request.LastUpdateDate = now; touch(projected, "receivingReceiptRequests", request.ReceiptRequestId); }
      assignApproval(projected, this._seed, "Purchase Order", identifier, po.OrderNumber, 1, projected.resources.procurementAgents.find((agent) => agent.Role === "Procurement Manager"), now);
      appendHistory(projected, this._seed, "Purchase Order", identifier, po.OrderNumber, "Submitted", prior, "Pending Approval", actor, null, now);
      touch(projected, "purchaseOrders", identifier);
      return { identifier, status: 200 };
    }
    if (action === "approve") {
      requireExactKeys(body, ["ActorId", "Comment"], ["ActorId"]);
      if (po.Status !== "Pending Approval") throw new ApiError(409, "FND-REST-STATE", "Only a Pending Approval purchase order may be approved.");
      if ("Comment" in body) requireText(body.Comment, "body.Comment", 500);
      const prior = po.Status;
      requireLifecycleTransition("purchaseOrders", prior, "Open");
      const approver = requireLookup(projected, "procurementAgents", body.ActorId, "body.ActorId");
      const task = activeApproval(projected, identifier);
      if (!task || task.AssigneeId !== approver.ProcurementAgentId) throw new ApiError(409, "FND-REST-APPROVAL", "ActorId is not the assigned simulated approver.");
      task.Status = "Approved"; task.CompletedDate = now; task.Comment = body.Comment ?? null; touch(projected, "approvalTasks", task.ApprovalTaskId);
      po.Status = "Open"; po.ApprovalDate = now; po.LastUpdateDate = now;
      for (const line of lines) { line.Status = "Open"; line.LastUpdateDate = now; touch(projected, "purchaseOrderLines", line.POLineId); }
      for (const schedule of projected.resources.purchaseOrderSchedules.filter((item) => item.POHeaderId === identifier)) { schedule.Status = "Open"; schedule.LastUpdateDate = now; touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); }
      for (const request of projected.resources.receivingReceiptRequests.filter((item) => item.POHeaderId === identifier)) { request.Status = "Open"; request.LastUpdateDate = now; touch(projected, "receivingReceiptRequests", request.ReceiptRequestId); }
      appendHistory(projected, this._seed, "Purchase Order", identifier, po.OrderNumber, "Approved", prior, "Open", approver, body.Comment ?? null, now);
      touch(projected, "purchaseOrders", identifier);
      return { identifier, status: 200 };
    }
    if (action === "cancel") {
      requireExactKeys(body, ["Reason"], ["Reason"]);
      if (!["Draft", "Pending Approval", "Open"].includes(po.Status)) throw new ApiError(409, "FND-REST-STATE", "This purchase order cannot be canceled.");
      if (projected.resources.receiptLines.some((line) => line.POHeaderId === identifier) || projected.resources.supplierInvoices.some((invoice) => invoice.POHeaderId === identifier)) throw new ApiError(409, "FND-REST-INTEGRITY", "A received or invoiced purchase order cannot be canceled.");
      requireText(body.Reason, "body.Reason", 500);
      const prior = po.Status;
      requireLifecycleTransition("purchaseOrders", prior, "Canceled");
      po.Status = "Canceled"; po.ClosedDate = now; po.LastUpdateDate = now;
      const task = activeApproval(projected, identifier);
      if (task) { task.Status = "Canceled"; task.CompletedDate = now; task.Comment = body.Reason; touch(projected, "approvalTasks", task.ApprovalTaskId); }
      for (const line of lines) { line.Status = "Canceled"; line.LastUpdateDate = now; touch(projected, "purchaseOrderLines", line.POLineId); }
      for (const schedule of projected.resources.purchaseOrderSchedules.filter((item) => item.POHeaderId === identifier)) { schedule.Status = "Canceled"; schedule.LastUpdateDate = now; touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); }
      for (const request of projected.resources.receivingReceiptRequests.filter((item) => item.POHeaderId === identifier)) { request.Status = "On Hold"; request.LastUpdateDate = now; touch(projected, "receivingReceiptRequests", request.ReceiptRequestId); }
      appendHistory(projected, this._seed, "Purchase Order", identifier, po.OrderNumber, "Canceled", prior, "Canceled", actor, body.Reason, now);
      touch(projected, "purchaseOrders", identifier);
      return { identifier, status: 200 };
    }
    if (action === "close") {
      requireExactKeys(body, ["Reason", "Mode"], ["Reason"]);
      if (po.Status !== "Open") throw new ApiError(409, "FND-REST-STATE", "Only an Open purchase order may be closed.");
      const mode = "Mode" in body ? body.Mode : "FINAL";
      if (!["FINAL", "RECEIVING"].includes(mode)) throw new ApiError(400, "FND-REST-VALIDATION", "Mode must be FINAL or RECEIVING.");
      if (mode === "FINAL" && decimalParts(po.OpenQuantity, 3) > 0n) throw new ApiError(409, "FND-REST-INTEGRITY", "FINAL close requires zero open quantity; use RECEIVING for a manual receiving close.");
      requireText(body.Reason, "body.Reason", 500);
      const prior = po.Status;
      const status = decimalParts(po.OpenQuantity, 3) === 0n ? "Closed" : "Closed for Receiving";
      requireLifecycleTransition("purchaseOrders", prior, status);
      po.Status = status; po.ClosedDate = now; po.LastUpdateDate = now;
      for (const line of lines) { line.Status = status; line.LastUpdateDate = now; touch(projected, "purchaseOrderLines", line.POLineId); }
      for (const schedule of projected.resources.purchaseOrderSchedules.filter((item) => item.POHeaderId === identifier)) { schedule.Status = status; schedule.LastUpdateDate = now; touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); }
      for (const request of projected.resources.receivingReceiptRequests.filter((item) => item.POHeaderId === identifier)) { request.Status = "Closed"; request.LastUpdateDate = now; touch(projected, "receivingReceiptRequests", request.ReceiptRequestId); }
      appendHistory(projected, this._seed, "Purchase Order", identifier, po.OrderNumber, "Closed", prior, status, actor, body.Reason, now);
      touch(projected, "purchaseOrders", identifier);
      return { identifier, status: 200 };
    }
    if (action === "receive") return this._receivePurchaseOrder(projected, po, body, now);
    throw new ApiError(404, "FND-REST-ACTION", `Unknown purchase order action ${action}.`);
  }

  _receivePurchaseOrder(projected, po, body, now) {
    requireExactKeys(body, ["InventoryOrganizationId", "PackingSlip", "lines"], ["InventoryOrganizationId", "lines"]);
    if (po.Status !== "Open") throw new ApiError(409, "FND-REST-STATE", "Receipts may be created only for an Open purchase order.");
    const priorPoStatus = po.Status;
    const org = requireLookup(projected, "inventoryOrganizations", body.InventoryOrganizationId, "body.InventoryOrganizationId");
    if (!org.ActiveFlag) throw new ApiError(400, "FND-REST-REFERENCE", "Inventory organization must be active.");
    if (!Array.isArray(body.lines) || !body.lines.length) throw new ApiError(400, "FND-REST-VALIDATION", "body.lines must be a non-empty array.");
    body.lines.forEach((item, index) => requireExactKeys(item, ["POLineId", "Quantity", "UOMCode"], ["POLineId", "Quantity"], `body.lines[${index}]`));
    ensureNoDuplicateIds(body.lines, "POLineId", "body.lines");
    const poLines = projected.resources.purchaseOrderLines.filter((line) => line.POHeaderId === po.POHeaderId);
    const selections = body.lines.map((selection, index) => {
      const line = poLines.find((item) => item.POLineId === requireId(selection.POLineId, `body.lines[${index}].POLineId`));
      if (!line) throw new ApiError(400, "FND-REST-REFERENCE", "A receipt line does not belong to this purchase order.");
      decimalParts(selection.Quantity, 3, `body.lines[${index}].Quantity`);
      if (decimalParts(selection.Quantity, 3) <= 0n || decimalParts(selection.Quantity, 3) > decimalParts(line.OpenQuantity, 3)) throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt quantity exceeds the purchase order open quantity.");
      if (selection.UOMCode !== undefined) {
        requireText(selection.UOMCode, `body.lines[${index}].UOMCode`, 8);
        if (selection.UOMCode !== line.UOMCode) throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt UOM must match the purchase order line UOM.");
      }
      const schedule = projected.resources.purchaseOrderSchedules.find((item) => item.POLineId === line.POLineId);
      if (schedule.InventoryOrganizationId !== org.InventoryOrganizationId) throw new ApiError(409, "FND-REST-INTEGRITY", "Receipt inventory organization must match each selected schedule.");
      return { selection, line, schedule };
    });
    const number = nextDocument(projected, "receipts", "RCV-MG-2026-");
    const receiptId = newIdentifier(this._seed, "receipts", number);
    selections.forEach(({ selection, line, schedule }, index) => {
      const receiptLineId = newIdentifier(this._seed, "receiptLines", `${number}-${index + 1}`);
      addRecord(projected, "receiptLines", {
        ReceiptLineId: receiptLineId, ReceiptHeaderId: receiptId, POHeaderId: po.POHeaderId,
        POLineId: line.POLineId, ScheduleId: schedule.ScheduleId, LineNumber: index + 1,
        ItemNumber: line.ItemNumber, ReceivedQuantity: selection.Quantity, ReturnedQuantity: "0.000",
        NetQuantity: selection.Quantity, UOMCode: line.UOMCode, InventoryOrganizationId: org.InventoryOrganizationId,
        DeliverToLocationId: schedule.DeliverToLocationId, Status: "Received", CreationDate: now, LastUpdateDate: now,
      });
      const received = decimalParts(line.ReceivedQuantity, 3) + decimalParts(selection.Quantity, 3);
      const returned = decimalParts(line.ReturnedQuantity, 3);
      line.ReceivedQuantity = scaledDecimal(received, 3);
      line.NetReceivedQuantity = scaledDecimal(received - returned, 3);
      line.OpenQuantity = scaledDecimal(decimalParts(line.OrderedQuantity, 3) - received + returned, 3);
      line.Status = decimalParts(line.OpenQuantity, 3) === 0n ? "Closed" : "Open"; line.LastUpdateDate = now;
      schedule.ReceivedQuantity = line.ReceivedQuantity; schedule.OpenQuantity = line.OpenQuantity; schedule.Status = line.Status; schedule.LastUpdateDate = now;
      const request = projected.resources.receivingReceiptRequests.find((item) => item.ScheduleId === schedule.ScheduleId);
      request.ReceivedQuantity = line.NetReceivedQuantity; request.OpenQuantity = line.OpenQuantity; request.Status = line.Status; request.LastUpdateDate = now;
      touch(projected, "purchaseOrderLines", line.POLineId); touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); touch(projected, "receivingReceiptRequests", request.ReceiptRequestId);
    });
    addRecord(projected, "receipts", {
      ReceiptHeaderId: receiptId, ReceiptNumber: number, POHeaderId: po.POHeaderId, OrderNumber: po.OrderNumber,
      SupplierId: po.SupplierId, SupplierName: po.SupplierName, BusinessUnitId: po.ProcurementBUId,
      InventoryOrganizationId: org.InventoryOrganizationId, ReceiptDate: now,
      PackingSlip: body.PackingSlip == null ? null : requireText(body.PackingSlip, "body.PackingSlip", 120),
      Status: "Received", LineCount: selections.length, CreationDate: now, LastUpdateDate: now,
    });
    updateHeaderTotals(projected, "purchaseOrders", po.POHeaderId);
    if (decimalParts(po.OpenQuantity, 3) === 0n) {
      requireLifecycleTransition("purchaseOrders", po.Status, "Closed");
      po.Status = "Closed"; po.ClosedDate = now;
    }
    po.LastUpdateDate = now; touch(projected, "purchaseOrders", po.POHeaderId);
    appendHistory(projected, this._seed, "Receipt", receiptId, number, "Received", null, "Received", projected.resources.procurementAgents[3], po.OrderNumber, now);
    appendHistory(projected, this._seed, "Purchase Order", po.POHeaderId, po.OrderNumber, "Receipt created", priorPoStatus, po.Status, projected.resources.procurementAgents[3], number, now);
    return { resource: "receipts", identifier: receiptId, status: 201 };
  }

  _returnReceipt(projected, receiptId, body, now) {
    requireExactKeys(body, ["Reason", "lines"], ["Reason", "lines"]);
    const receipt = findRecord(projected, "receipts", receiptId);
    if (receipt.Status === "Returned") throw new ApiError(409, "FND-REST-STATE", "A fully returned receipt is read-only.");
    requireText(body.Reason, "body.Reason", 500);
    if (!Array.isArray(body.lines) || !body.lines.length) throw new ApiError(400, "FND-REST-VALIDATION", "body.lines must be a non-empty array.");
    body.lines.forEach((item, index) => requireExactKeys(item, ["ReceiptLineId", "Quantity", "UOMCode"], ["ReceiptLineId", "Quantity"], `body.lines[${index}]`));
    ensureNoDuplicateIds(body.lines, "ReceiptLineId", "body.lines");
    const receiptLines = projected.resources.receiptLines.filter((line) => line.ReceiptHeaderId === receiptId);
    const po = findRecord(projected, "purchaseOrders", receipt.POHeaderId);
    const priorReceiptStatus = receipt.Status;
    const priorPoStatus = po.Status;
    body.lines.forEach((selection, index) => {
      const line = receiptLines.find((item) => item.ReceiptLineId === requireId(selection.ReceiptLineId, `body.lines[${index}].ReceiptLineId`));
      if (!line) throw new ApiError(400, "FND-REST-REFERENCE", "A return line does not belong to this receipt.");
      decimalParts(selection.Quantity, 3, `body.lines[${index}].Quantity`);
      const available = decimalParts(line.ReceivedQuantity, 3) - decimalParts(line.ReturnedQuantity, 3);
      if (decimalParts(selection.Quantity, 3) <= 0n || decimalParts(selection.Quantity, 3) > available) throw new ApiError(409, "FND-REST-INTEGRITY", "Return quantity exceeds the receipt line returnable quantity.");
      const invoiced = projected.resources.supplierInvoiceLines
        .filter((invoiceLine) => invoiceLine.ReceiptLineId === line.ReceiptLineId)
        .reduce((sum, invoiceLine) => sum + decimalParts(invoiceLine.Quantity, 3), 0n);
      if (decimalParts(selection.Quantity, 3) > available - invoiced) throw new ApiError(409, "FND-REST-INTEGRITY", "Return quantity would reduce this receipt line below its invoiced quantity.");
      if (selection.UOMCode !== undefined) {
        requireText(selection.UOMCode, `body.lines[${index}].UOMCode`, 8);
        if (selection.UOMCode !== line.UOMCode) throw new ApiError(409, "FND-REST-INTEGRITY", "Return UOM must match the receipt line UOM.");
      }
      const returned = decimalParts(line.ReturnedQuantity, 3) + decimalParts(selection.Quantity, 3);
      line.ReturnedQuantity = scaledDecimal(returned, 3);
      line.NetQuantity = scaledDecimal(decimalParts(line.ReceivedQuantity, 3) - returned, 3);
      line.Status = decimalParts(line.NetQuantity, 3) === 0n ? "Returned" : "Partially Returned"; line.LastUpdateDate = now;
      const poLine = findRecord(projected, "purchaseOrderLines", line.POLineId);
      poLine.ReturnedQuantity = scaledDecimal(decimalParts(poLine.ReturnedQuantity, 3) + decimalParts(selection.Quantity, 3), 3);
      poLine.NetReceivedQuantity = scaledDecimal(decimalParts(poLine.ReceivedQuantity, 3) - decimalParts(poLine.ReturnedQuantity, 3), 3);
      poLine.OpenQuantity = scaledDecimal(decimalParts(poLine.OrderedQuantity, 3) - decimalParts(poLine.NetReceivedQuantity, 3), 3);
      poLine.LastUpdateDate = now;
      const schedule = findRecord(projected, "purchaseOrderSchedules", line.ScheduleId);
      schedule.ReturnedQuantity = poLine.ReturnedQuantity; schedule.OpenQuantity = poLine.OpenQuantity; schedule.LastUpdateDate = now;
      const request = projected.resources.receivingReceiptRequests.find((item) => item.ScheduleId === schedule.ScheduleId);
      request.ReceivedQuantity = poLine.NetReceivedQuantity; request.OpenQuantity = poLine.OpenQuantity; request.LastUpdateDate = now;
      touch(projected, "receiptLines", line.ReceiptLineId); touch(projected, "purchaseOrderLines", poLine.POLineId);
      touch(projected, "purchaseOrderSchedules", schedule.ScheduleId); touch(projected, "receivingReceiptRequests", request.ReceiptRequestId);
    });
    receipt.Status = receiptLines.every((line) => decimalParts(line.NetQuantity, 3) === 0n) ? "Returned" : "Partially Returned";
    requireLifecycleTransition("receipts", priorReceiptStatus, receipt.Status);
    receipt.LastUpdateDate = now; touch(projected, "receipts", receiptId);
    updateHeaderTotals(projected, "purchaseOrders", po.POHeaderId);
    if (po.Status === "Closed") {
      requireLifecycleTransition("purchaseOrders", po.Status, "Open");
      po.Status = "Open"; po.ClosedDate = null;
    }
    requireLifecycleTransition("purchaseOrders", priorPoStatus, po.Status);
    for (const poLine of projected.resources.purchaseOrderLines.filter((line) => line.POHeaderId === po.POHeaderId)) {
      const schedule = projected.resources.purchaseOrderSchedules.find((item) => item.POLineId === poLine.POLineId);
      const request = projected.resources.receivingReceiptRequests.find((item) => item.ScheduleId === schedule.ScheduleId);
      const open = decimalParts(poLine.OpenQuantity, 3);
      poLine.Status = purchaseOrderChildStatus(po.Status, open);
      schedule.Status = purchaseOrderChildStatus(po.Status, open);
      request.Status = receiptRequestStatus(po.Status, open);
      if (poLine.LastUpdateDate === now) {
        schedule.LastUpdateDate = now;
        request.LastUpdateDate = now;
      }
    }
    po.LastUpdateDate = now; touch(projected, "purchaseOrders", po.POHeaderId);
    appendHistory(projected, this._seed, "Receipt", receiptId, receipt.ReceiptNumber, "Returned", priorReceiptStatus, receipt.Status, projected.resources.procurementAgents[3], body.Reason, now);
    appendHistory(projected, this._seed, "Purchase Order", po.POHeaderId, po.OrderNumber, "Receipt returned", priorPoStatus, po.Status, projected.resources.procurementAgents[3], receipt.ReceiptNumber, now);
    return { resource: "receipts", identifier: receiptId, status: 200 };
  }

  state() {
    return {
      generation: this._generation,
      clock: this.now(),
      resources: sortedResources(this._resources),
      counters: clone(this._counters),
      revisions: clone(this._revisions),
      retry: clone(this._retry),
      faults: clone(this._faults),
    };
  }

  stateDigest() {
    return sha256(canonicalStringify(this.state()));
  }

  contentDigest() {
    return sha256(canonicalStringify(sortedResources(this._resources)));
  }

  traceDigest() {
    return sha256(canonicalStringify(this._trace));
  }

  reset() {
    const nextGeneration = this._generation + 1;
    this._journalOperation({ type: "reset" });
    this._resources = clone(this._seed.resources);
    this._counters = clone(this._seed.counters);
    this._revisions = initializeRevisions(this._resources);
    this._generation = nextGeneration;
    this._clockMs = Date.parse(this._seed.epoch);
    this._faults = [];
    this._idempotency.clear();
    this._reservations.clear();
    this._traceEvent("state.reset", { generation: nextGeneration });
    return this.stateDigest();
  }

  exportRun() {
    if (this._activeCalls.size) throw new ProcurementTwinError("Cannot export a run while requests are still active.", "TWIN_RUN_ACTIVE");
    return clone({
      format: "static-procurement-cloud-lab-run",
      version: 2,
      seed: this._seed,
      configuration: { retry: this._retry },
      operations: this._operations,
      final: {
        stateDigest: this.stateDigest(),
        contentDigest: this.contentDigest(),
        traceDigest: this.traceDigest(),
        generation: this._generation,
        clock: this.now(),
        logicalOrdinal: this._logicalOrdinal,
        journalOrdinal: this._journalOrdinal,
        outcomeOrdinal: this._outcomeOrdinal,
        settlementOrdinal: this._settlementOrdinal,
        commitOrdinal: this._commitOrdinal,
        concurrencyGroup: this._nextConcurrencyGroup,
      },
    });
  }

  async replay(run) {
    requirePlainObject(run, "run");
    if (run.format !== "static-procurement-cloud-lab-run" || run.version !== 2 || !Array.isArray(run.operations)) throw new TypeError("unsupported replay format");
    const replayed = new ProcurementTwin({ seed: run.seed, retry: run.configuration?.retry || {} });
    const requestTypes = new Set(["request", "reservationJoin", "reservationConflict"]);
    let pending = [];
    let activeGroup = null;
    const flush = async () => {
      await Promise.all(pending);
      pending = [];
      activeGroup = null;
    };
    const invoke = (operation) => {
      const replayInit = {
        method: operation.method,
        headers: operation.headers,
      };
      for (const key of operation.extraInitKeys || []) replayInit[key] = null;
      const replayBody = bodyFromRepresentation(operation.body);
      if (replayBody !== undefined) replayInit.body = replayBody;
      const replayMethod = operation.requestMode === "request" ? "request" : "fetch";
      const input = typeof operation.input === "string"
        ? operation.input
        : operation.input?.kind === "unsupported"
          ? {}
          : operation.url;
      const callInit = operation.invalidInit
        ? Object.assign(Object.create({ invalid: true }), replayInit)
        : replayInit;
      return (async () => {
        try {
          const response = await replayed[replayMethod](input, callInit);
          await response.text();
        } catch {
          // The generated journal below verifies the exact exported error outcome.
        }
      })();
    };
    for (const [index, operation] of run.operations.entries()) {
      requirePlainObject(operation, `run.operations[${index}]`);
      if (operation.journalOrdinal !== index + 1) throw new ProcurementTwinError(`Replay journal operation ${index} is out of order.`, "TWIN_REPLAY_MISMATCH");
      const isRequest = requestTypes.has(operation.type);
      if (isRequest) {
        if (!Number.isSafeInteger(operation.concurrencyGroup) || operation.concurrencyGroup < 1) {
          throw new TypeError(`run.operations[${index}].concurrencyGroup is invalid`);
        }
        if (pending.length && operation.concurrencyGroup !== activeGroup) await flush();
        if (!pending.length) activeGroup = operation.concurrencyGroup;
        pending.push(invoke(operation));
        continue;
      }
      if (pending.length && operation.concurrencyGroup !== activeGroup) await flush();
      if (operation.type === "advanceTime") replayed.advanceTime(operation.milliseconds);
      else if (operation.type === "setFaultPlan") replayed.setFaultPlan(operation.plan);
      else if (operation.type === "clearFaults") replayed.clearFaults();
      else if (operation.type === "reset") replayed.reset();
      else throw new TypeError(`unknown replay operation type ${operation.type}`);
    }
    if (pending.length) await flush();
    if (canonicalStringify(replayed._operations) !== canonicalStringify(run.operations)) {
      throw new ProcurementTwinError("Replay invocation journal, outcomes, or ordering do not match the exported run.", "TWIN_REPLAY_MISMATCH");
    }
    const actual = {
      stateDigest: replayed.stateDigest(),
      contentDigest: replayed.contentDigest(),
      traceDigest: replayed.traceDigest(),
      generation: replayed._generation,
      clock: replayed.now(),
      logicalOrdinal: replayed._logicalOrdinal,
      journalOrdinal: replayed._journalOrdinal,
      outcomeOrdinal: replayed._outcomeOrdinal,
      settlementOrdinal: replayed._settlementOrdinal,
      commitOrdinal: replayed._commitOrdinal,
      concurrencyGroup: replayed._nextConcurrencyGroup,
    };
    if (run.final && canonicalStringify(actual) !== canonicalStringify(run.final)) throw new ProcurementTwinError("Replay final digests or clock do not match the exported run.", "TWIN_REPLAY_MISMATCH");
    this._seed = clone(replayed._seed);
    this._retry = clone(replayed._retry);
    this._resources = clone(replayed._resources);
    this._counters = clone(replayed._counters);
    this._revisions = clone(replayed._revisions);
    this._generation = replayed._generation;
    this._clockMs = replayed._clockMs;
    this._faults = clone(replayed._faults);
    this._trace = clone(replayed._trace);
    this._traceOrdinal = replayed._traceOrdinal;
    this._logicalOrdinal = replayed._logicalOrdinal;
    this._journalOrdinal = replayed._journalOrdinal;
    this._outcomeOrdinal = replayed._outcomeOrdinal;
    this._settlementOrdinal = replayed._settlementOrdinal;
    this._commitOrdinal = replayed._commitOrdinal;
    this._nextConcurrencyGroup = replayed._nextConcurrencyGroup;
    this._activeConcurrencyGroup = null;
    this._activeCalls = new Set();
    this._idempotency = new Map(replayed._idempotency);
    this._reservations = new Map();
    this._operations = clone(replayed._operations);
    this._recordOperations = true;
    return actual;
  }
}

export function createProcurementTwin(options) {
  return new ProcurementTwin(options);
}

export const createTwin = createProcurementTwin;
