/**
 * Classifies errors from pending tracker transaction recovery so the server
 * retries transient failures and stops on permanent workspace problems.
 */

const RETRYABLE_RECOVERY_FS_CODES = new Set([
  "EBUSY",
  "EAGAIN",
  "EIO",
  "EACCES",
  "EPERM",
  "EMFILE",
  "ENFILE",
  "LOCK_TIMEOUT",
]);

const PERMANENT_RECOVERY_FS_CODES = new Set(["ELOOP", "ENOTDIR", "ENAMETOOLONG", "EISDIR"]);

/** 409 workspace_error messages raised by concurrent changes during a write. */
const RACE_MESSAGE_RE =
  /during write|while staging|directory identity changed|before rename|non-regular file or symlink/;

export function isRetryableRecoveryError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const code = Reflect.get(error, "code");
  const status = Reflect.get(error, "status");
  const fsCode = Reflect.get(error, "fsCode");
  if (status === 503 || code === "lock_timeout") return true;
  if (status === 409 && code === "conflict") return true;
  // Concurrent-change races stay retryable even when a filesystem code was wrapped.
  if (status === 409 && code === "workspace_error") {
    const message = Reflect.get(error, "message");
    if (typeof message === "string" && RACE_MESSAGE_RE.test(message)) {
      // A wrapped permanent filesystem error (symlink loop, not a directory)
      // stays permanent even when the message mentions a write.
      return !(typeof fsCode === "string" && PERMANENT_RECOVERY_FS_CODES.has(fsCode));
    }
  }
  // A wrapped filesystem failure keeps its original code.
  if (typeof fsCode === "string") return RETRYABLE_RECOVERY_FS_CODES.has(fsCode);
  // Server-side failures, including transient realpath failures wrapped as 500.
  if (typeof status === "number" && status >= 500) return true;
  if (typeof status === "number" && status >= 400 && status < 500) {
    if (status === 409 && code === "workspace_error") {
      const message = Reflect.get(error, "message");
      return typeof message === "string" && RACE_MESSAGE_RE.test(message);
    }
    return false;
  }
  if (typeof code === "string") return RETRYABLE_RECOVERY_FS_CODES.has(code);
  return false;
}
