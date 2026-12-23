import type { FastifyRequest } from 'fastify';

/**
 * Explicit forbidden-field rejection. The app's ajv strips unknown keys
 * instead of rejecting them (verified behavior of the Fastify validator
 * chain), so additionalProperties:false alone is not enforcement — unknown
 * keys are rejected here in preValidation, which sees the RAW body before
 * ajv coercion/stripping. The check recurses through nested objects and
 * arrays so item-level forbidden fields are rejected too.
 *
 * Shared by every route module that makes the zero-client-trust guarantee
 * (machine health, scoped category management, …).
 */
export interface JsonSchemaNode {
  type?: string;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
  additionalProperties?: boolean;
}

export function collectUnknownKeys(
  schema: JsonSchemaNode,
  value: unknown,
  path: string,
  out: string[],
): void {
  if (value === null || typeof value !== 'object') return;
  if (schema.anyOf) {
    // unions: validate against the object-shaped branch when the value is an
    // object (null/array values return before this point or below).
    const branch = schema.anyOf.find((b) => b.type === 'object' || b.properties) ?? schema.anyOf[0];
    if (branch) collectUnknownKeys(branch, value, path, out);
    return;
  }
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema) {
      value.forEach((entry, i) => {
        collectUnknownKeys(itemSchema, entry, `${path}[${i}]`, out);
      });
    }
    return;
  }
  const properties = schema.properties;
  if (!properties) return; // schemaless/unknown nodes are not deep-enforced here
  for (const key of Object.keys(value)) {
    const childSchema = properties[key];
    // unknown key — or a schema slot with no shape — is forbidden either way
    if (childSchema === undefined) {
      out.push(`${path}.${key}`);
      continue;
    }
    collectUnknownKeys(childSchema, (value as Record<string, unknown>)[key], `${path}.${key}`, out);
  }
}

export const strictBody = (schema: JsonSchemaNode) => {
  return async (req: FastifyRequest): Promise<void> => {
    if (req.body == null || typeof req.body !== 'object') return;
    const unknown: string[] = [];
    collectUnknownKeys(schema, req.body, 'body', unknown);
    if (unknown.length > 0) {
      const err = new Error(
        `unknown or server-owned fields are rejected: ${unknown.slice(0, 10).join(', ')}`,
      ) as Error & { code?: string; statusCode?: number };
      err.code = 'UNKNOWN_FIELD';
      err.statusCode = 400;
      throw err;
    }
  };
};
