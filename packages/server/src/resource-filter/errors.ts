/**
 * Why a resource filter, or what was asked of it, was refused. Every helper
 * fails closed: a field or kind it does not know, or a condition it cannot
 * render, throws instead of being left out (pontive-spec 60 D13).
 *
 * - `unknown_kind`: the answer's `kind` is not `all`, `none` or `conditional`.
 * - `unknown_field`: the answer has a field this SDK does not know.
 * - `invalid_answer`: a field has the wrong shape, an entry is named both by
 *   `id` and by `external_id` or by neither, or `all` or `none` comes with
 *   conditions.
 * - `missing_column`: a condition needs a column (or a row value, for
 *   `explain`) the mapping does not give.
 * - `unmapped_type`: a subtree's type is not the one the `hierarchy` table holds.
 * - `unknown_action`: an action that is not among the answer's `more_actions`.
 * - `invalid_option`: an option is missing, unknown or malformed.
 */
export type ResourceFilterErrorCode =
  | "unknown_kind"
  | "unknown_field"
  | "invalid_answer"
  | "missing_column"
  | "unmapped_type"
  | "unknown_action"
  | "invalid_option";

export class ResourceFilterError extends Error {
  /** Why: one of {@link ResourceFilterErrorCode}. */
  readonly code: ResourceFilterErrorCode;
  /** The field, column or option at fault, as `conditions.subtrees[0].include_self` or `columns.ancestors`. */
  readonly field: string;

  constructor(code: ResourceFilterErrorCode, field: string, message: string) {
    super(`pontive: resource filter: ${message}`);
    this.name = "ResourceFilterError";
    this.code = code;
    this.field = field;
  }
}
