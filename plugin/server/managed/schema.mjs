// The shipped JSON contract is the single source of request validation rules.
// Deliberately supports only the keywords used by this local, trusted contract.
import fs from 'node:fs';
import { fail } from '../util.js';

const contract = JSON.parse(fs.readFileSync(new URL('../../contracts/agentos-managed-v1.json', import.meta.url), 'utf8'));

function matches(value, schema) {
  if (schema.$ref) return matches(value, contract.$defs[schema.$ref.split('/').at(-1)]);
  if (schema.const !== undefined && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) return false;
  if (schema.type === 'string' && typeof value !== 'string') return false;
  if (schema.type === 'integer' && !Number.isSafeInteger(value)) return false;
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) return false;
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) return false;
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return false;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties || {}, key)) {
        if (!matches(entry, schema.properties[key])) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  if (schema.anyOf && !schema.anyOf.some((branch) => matches(value, branch))) return false;
  if (schema.oneOf && schema.oneOf.filter((branch) => matches(value, branch)).length !== 1) return false;
  return true;
}

export function validateManagedSchema(request) {
  if (!matches(request, contract)) throw fail('INVALID_REQUEST', '请求不符合受管能力合同');
}

export function validateManagedLimits(limits) {
  if (limits !== undefined && !matches(limits, contract.$defs.limits)) {
    throw fail('APPROVAL_REQUIRED', '签名配额无效');
  }
}
