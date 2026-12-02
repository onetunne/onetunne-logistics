/**
 * Етап 7 (S7-1): відмова запиту читання з кодом TOOL_ERROR_CODES (без тексту — повідомлення будує toolErrorBody).
 */
import type { ToolErrorCode } from "../types";

export class CommandToolError extends Error {
  constructor(readonly code: Extract<ToolErrorCode, "not_found" | "invalid_input" | "forbidden" | "owner_only" | "error">) {
    super(code);
    this.name = "CommandToolError";
  }
}

export const notFound = () => new CommandToolError("not_found");
export const invalidInput = () => new CommandToolError("invalid_input");
