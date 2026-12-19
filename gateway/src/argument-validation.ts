import { Ajv, type AnySchema, type ValidateFunction } from "ajv";
import { createRequire } from "node:module";
import { computeSchemaHash } from "./downstream.js";

const addFormats = createRequire(import.meta.url)("ajv-formats") as typeof import("ajv-formats").default;

export interface ToolArgumentValidation {
  valid: boolean;
  errors: string[];
}

const ajv = new Ajv({
  allErrors: true,
  strict: false,
  allowUnionTypes: true,
  coerceTypes: false,
  removeAdditional: false,
  useDefaults: false
});
addFormats(ajv);

const compiledValidators = new Map<string, ValidateFunction>();

export function validateToolArguments(schema: unknown, arguments_: unknown): ToolArgumentValidation {
  try {
    const schemaHash = computeSchemaHash(schema);
    let validate = compiledValidators.get(schemaHash);
    if (!validate) {
      const compiled = ajv.compile(schema as AnySchema);
      compiledValidators.set(schemaHash, compiled);
      validate = compiled;
    }
    const validator = validate;
    if (validator(arguments_)) return { valid: true, errors: [] };
    return {
      valid: false,
      errors: (validator.errors ?? []).slice(0, 20).map((error) =>
        `${error.instancePath || "/"} ${error.message ?? "does not match the tool schema"}`.slice(0, 300)
      )
    };
  } catch {
    return { valid: false, errors: ["Tool input schema could not be validated"] };
  }
}
