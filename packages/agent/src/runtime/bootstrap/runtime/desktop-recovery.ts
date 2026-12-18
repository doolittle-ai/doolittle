import { isRecoverablePgliteStartupFailure } from "@doolittle/contracts/engine";
import {
  getPgliteErrorCode,
  PGLITE_ERROR_CODES,
} from "@elizaos/plugin-sql/errors";

/** Prefer the SDK's typed cause chain to an outer initialization error.
 * An active lock or manual reset instruction must keep the store in place. */
export function canRecoverDesktopDatabase(error: unknown): boolean {
  const code = getPgliteErrorCode(error);
  return code === null
    ? isRecoverablePgliteStartupFailure(
        error instanceof Error ? error.message : String(error),
      )
    : code === PGLITE_ERROR_CODES.CORRUPT_DATA;
}
