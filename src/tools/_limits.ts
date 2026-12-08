import { Type } from "@sinclair/typebox";
import { z } from "zod";

/** Bounds for caller-supplied graph text, shared by the MCP (zod) and plugin (TypeBox) schemas. */
export const MAX_ID_LENGTH = 64;
export const MAX_NAME_LENGTH = 256;
export const MAX_TYPE_LENGTH = 128;
export const MAX_VALUE_LENGTH = 4096;
export const MAX_LABEL_LENGTH = 1024;
export const MAX_PROPERTY_COUNT = 64;
export const MAX_PROPERTY_KEY_LENGTH = 128;
export const MAX_PROPERTY_VALUE_LENGTH = 4096;

export const zodProperties = () =>
  z
    .record(z.string().max(MAX_PROPERTY_KEY_LENGTH), z.string().max(MAX_PROPERTY_VALUE_LENGTH))
    .refine((record) => Object.keys(record).length <= MAX_PROPERTY_COUNT, {
      message: `at most ${MAX_PROPERTY_COUNT} properties`,
    });

export const typeboxProperties = () =>
  Type.Record(
    // TypeBox applies a record key schema as a pattern, so bound the key length with one.
    Type.String({ pattern: `^[\\s\\S]{0,${MAX_PROPERTY_KEY_LENGTH}}$` }),
    Type.String({ maxLength: MAX_PROPERTY_VALUE_LENGTH }),
    { maxProperties: MAX_PROPERTY_COUNT, additionalProperties: false },
  );
