import { describe, expect, it } from "vitest";
import { isRetryableRecoveryError } from "../arsenal/src/applications/recovery-retry.ts";
import { ApplicationWriteError } from "../arsenal/src/applications/writer.ts";

describe("recovery retry classification", () => {
  it("retries transient filesystem errors, lock timeouts, conflicts, and 5xx", () => {
    for (const code of ["EBUSY", "EACCES", "EIO", "EPERM", "EAGAIN"]) {
      expect(isRetryableRecoveryError(Object.assign(new Error("fs"), { code }))).toBe(true);
    }
    expect(isRetryableRecoveryError(new ApplicationWriteError(503, "lock_timeout", "busy"))).toBe(
      true,
    );
    expect(isRetryableRecoveryError(new ApplicationWriteError(409, "conflict", "changed"))).toBe(
      true,
    );
    expect(
      isRetryableRecoveryError(
        new ApplicationWriteError(500, "workspace_error", "Could not verify the engine directory"),
      ),
    ).toBe(true);
    expect(
      isRetryableRecoveryError(
        new ApplicationWriteError(409, "workspace_error", "Target folder changed during write"),
      ),
    ).toBe(true);
  });

  it("retries a wrapped transient filesystem error and stops on permanent errors", () => {
    const wrapped = new ApplicationWriteError(409, "workspace_error", "Configured target path");
    wrapped.fsCode = "EACCES";
    expect(isRetryableRecoveryError(wrapped)).toBe(true);
    const wrappedPermanent = new ApplicationWriteError(409, "workspace_error", "Configured");
    wrappedPermanent.fsCode = "ELOOP";
    expect(isRetryableRecoveryError(wrappedPermanent)).toBe(false);
    expect(isRetryableRecoveryError(Object.assign(new Error("loop"), { code: "ELOOP" }))).toBe(
      false,
    );
    expect(isRetryableRecoveryError(new ApplicationWriteError(403, "workspace_error", "x"))).toBe(
      false,
    );
    expect(
      isRetryableRecoveryError(
        new ApplicationWriteError(
          409,
          "workspace_error",
          "The status ledger resolves to a different folder than the tracker during recovery.",
        ),
      ),
    ).toBe(false);
  });
});

describe("round 20 retry races", () => {
  it("retries staged temp replacement and non-regular target races even with a wrapped code", () => {
    expect(
      isRetryableRecoveryError(
        new ApplicationWriteError(
          409,
          "workspace_error",
          "Staged temp file was replaced before rename.",
        ),
      ),
    ).toBe(true);
    expect(
      isRetryableRecoveryError(
        new ApplicationWriteError(
          409,
          "workspace_error",
          "Target path changed to a non-regular file or symlink; refusing to replace.",
        ),
      ),
    ).toBe(true);
    const aliasGone = new ApplicationWriteError(
      409,
      "workspace_error",
      "Configured target path could not be verified during write.",
    );
    aliasGone.fsCode = "ENOENT";
    expect(isRetryableRecoveryError(aliasGone)).toBe(true);
  });
});

describe("round 21 retry classification", () => {
  it("stops on a permanent ELOOP wrapped by the real path-verification message", () => {
    for (const fsCode of ["ELOOP", "ENOTDIR", "ENAMETOOLONG", "EISDIR"]) {
      const wrapped = new ApplicationWriteError(
        409,
        "workspace_error",
        "Configured target path could not be verified during write.",
      );
      wrapped.fsCode = fsCode;
      expect(isRetryableRecoveryError(wrapped)).toBe(false);
    }
  });

  it("retries a staged temp that vanished before rename", () => {
    const vanished = new ApplicationWriteError(
      409,
      "workspace_error",
      "Staged temp file or destination disappeared before rename.",
    );
    vanished.fsCode = "ENOENT";
    expect(isRetryableRecoveryError(vanished)).toBe(true);
  });
});
