export interface SchemaValidation {
  ok: boolean;
  errors: string[];
  value: any;
}

/**
 * Validates and coerces tool arguments against the JSON Schema subset the
 * platform supports for tool definitions. Models produce loosely typed JSON,
 * so numeric strings are coerced, unknown properties are dropped and every
 * constraint violation is reported with its path.
 */
export function validateAgainstSchema(schema: any, input: unknown): SchemaValidation {
  const errors: string[] = [];
  const root = schema && typeof schema === 'object' ? schema : { type: 'object', properties: {} };

  function coerce(node: any, value: any, path: string): any {
    if (node === true || node === undefined || node === null) return value;
    if (value === null || value === undefined) {
      if (node.type === 'string') return undefined;
      return value;
    }
    const type = node.type;
    if (type === 'object' || (!type && node.properties)) {
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          errors.push(`${path || 'arguments'} must be an object`);
          return {};
        }
      }
      if (typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${path || 'arguments'} must be an object`);
        return {};
      }
      const out: Record<string, any> = {};
      const properties = node.properties ?? {};
      for (const key of Object.keys(properties)) {
        const childPath = path ? `${path}.${key}` : key;
        if (value[key] === undefined) continue;
        const coerced = coerce(properties[key], value[key], childPath);
        if (coerced !== undefined) out[key] = coerced;
      }
      if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        for (const key of Object.keys(value)) {
          if (!(key in properties)) out[key] = value[key];
        }
      }
      for (const required of node.required ?? []) {
        if (out[required] === undefined || out[required] === '') {
          errors.push(`${path ? `${path}.` : ''}${required} is required`);
        }
      }
      return out;
    }
    if (type === 'array') {
      if (!Array.isArray(value)) {
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch {
            errors.push(`${path} must be an array`);
            return [];
          }
        }
        if (!Array.isArray(value)) {
          errors.push(`${path} must be an array`);
          return [];
        }
      }
      const items = node.items ?? true;
      return value.map((item: any, index: number) => coerce(items, item, `${path}[${index}]`));
    }
    if (type === 'integer' || type === 'number') {
      const numeric = typeof value === 'string' ? Number(value) : value;
      if (typeof numeric !== 'number' || Number.isNaN(numeric)) {
        errors.push(`${path} must be a number`);
        return undefined;
      }
      if (type === 'integer' && !Number.isInteger(numeric)) {
        errors.push(`${path} must be an integer`);
        return undefined;
      }
      if (node.minimum !== undefined && numeric < Number(node.minimum)) {
        errors.push(`${path} must be >= ${node.minimum}`);
      }
      if (node.maximum !== undefined && numeric > Number(node.maximum)) {
        errors.push(`${path} must be <= ${node.maximum}`);
      }
      return numeric;
    }
    if (type === 'boolean') {
      if (typeof value === 'boolean') return value;
      if (value === 'true') return true;
      if (value === 'false') return false;
      errors.push(`${path} must be a boolean`);
      return undefined;
    }
    if (type === 'string' || !type) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      if (node.enum && !node.enum.includes(text)) {
        errors.push(`${path} must be one of: ${node.enum.join(', ')}`);
      }
      if (node.minLength !== undefined && text.length < Number(node.minLength)) {
        errors.push(`${path} must be at least ${node.minLength} characters`);
      }
      if (node.maxLength !== undefined && text.length > Number(node.maxLength)) {
        errors.push(`${path} must be at most ${node.maxLength} characters`);
      }
      return text;
    }
    return value;
  }

  const value = coerce(root, input, '');
  return { ok: errors.length === 0, errors, value };
}

export function emptySchema(): Record<string, any> {
  return { type: 'object', properties: {} };
}
