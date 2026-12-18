/**
 * Canonical object guard for untrusted JSON at the control-API boundary.
 * It only proves "plain object"; every consumed field is validated individually.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
