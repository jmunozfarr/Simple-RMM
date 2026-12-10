import { describe, expect, it } from "vitest";

import {
  clearedOperatorSessionCookie,
  clearedOperatorTransactionCookie,
  createOpaqueAuthenticationBearer,
  digestOpaqueAuthenticationBearer,
  disposeOpaqueAuthenticationBearer,
  encodeOpaqueAuthenticationBearer,
  extractOpaqueAuthenticationCookie,
  opaqueAuthenticationBearersMatch,
  operatorSessionCookie,
  operatorTransactionCookie,
  OPERATOR_SESSION_COOKIE_NAME,
  OPERATOR_TRANSACTION_COOKIE_NAME,
  parseOpaqueAuthenticationBearer,
  requireTrustedOriginForUnsafeRequest,
} from "../../src/operator-authentication/boundary.js";

describe("operator authentication bearer boundary", () => {
  it("creates one opaque 32-byte bearer and exposes only canonical transport or digest copies", () => {
    const randomBytes = Buffer.alloc(32, 0xab);
    const requestedSizes: number[] = [];
    const bearer = createOpaqueAuthenticationBearer((size) => {
      requestedSizes.push(size);
      return randomBytes;
    });

    expect(requestedSizes).toEqual([32]);
    expect(randomBytes.every((byte) => byte === 0)).toBe(true);
    expect(JSON.stringify(bearer)).toBe("{}");
    expect(encodeOpaqueAuthenticationBearer(bearer)).toBe(
      "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
    );

    const digest = digestOpaqueAuthenticationBearer(bearer);
    try {
      expect(digest.toString("hex")).toBe(
        "9a2db2e23f1504cd056606553ac049c5e718e8f9ce9233876df1a7a1821af885",
      );
    } finally {
      digest.fill(0);
      disposeOpaqueAuthenticationBearer(bearer);
    }
  });

  it("parses only canonical base64url bearers and compares their hidden bytes", () => {
    const encoded = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
    const left = parseOpaqueAuthenticationBearer(encoded);
    const right = parseOpaqueAuthenticationBearer(encoded);
    const different = parseOpaqueAuthenticationBearer(
      "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo",
    );

    try {
      expect(opaqueAuthenticationBearersMatch(left, right)).toBe(true);
      expect(opaqueAuthenticationBearersMatch(left, different)).toBe(false);
      expect(encodeOpaqueAuthenticationBearer(left)).toBe(encoded);
    } finally {
      disposeOpaqueAuthenticationBearer(left);
      disposeOpaqueAuthenticationBearer(right);
      disposeOpaqueAuthenticationBearer(different);
    }
  });

  it.each([
    undefined,
    "",
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}=`,
    `${"A".repeat(42)}+`,
    `${"A".repeat(42)}/`,
    `${"A".repeat(42)}é`,
  ])("rejects a non-canonical bearer value", (value) => {
    expect(() => parseOpaqueAuthenticationBearer(value)).toThrowError(
      "invalid operator authentication bearer",
    );
  });

  it("extracts exactly one canonical trusted cookie from one raw Cookie field", () => {
    const encoded = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
    const bearer = extractOpaqueAuthenticationCookie(
      [
        "Host",
        "ops.example.test",
        "Cookie",
        `unrelated=present; ${OPERATOR_SESSION_COOKIE_NAME}=${encoded}`,
      ],
      OPERATOR_SESSION_COOKIE_NAME,
    );

    if (bearer === undefined) {
      throw new Error("trusted cookie was unexpectedly absent");
    }

    try {
      expect(encodeOpaqueAuthenticationBearer(bearer)).toBe(encoded);
      expect(
        extractOpaqueAuthenticationCookie(
          ["Host", "ops.example.test"],
          OPERATOR_SESSION_COOKIE_NAME,
        ),
      ).toBeUndefined();
    } finally {
      disposeOpaqueAuthenticationBearer(bearer);
    }
  });

  it.each([
    [
      "duplicate Cookie fields",
      [
        "Cookie",
        `${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`,
        "cookie",
        `${OPERATOR_SESSION_COOKIE_NAME}=${"B".repeat(43)}`,
      ],
    ],
    [
      "duplicate trusted names",
      [
        "Cookie",
        `${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}; ${OPERATOR_SESSION_COOKIE_NAME}=${"B".repeat(43)}`,
      ],
    ],
    ["odd raw-header framing", ["Cookie"]],
    ["malformed target", ["Cookie", `${OPERATOR_SESSION_COOKIE_NAME}=not-canonical`]],
    ["leading Cookie whitespace", ["Cookie", ` ${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`]],
    [
      "trailing Cookie whitespace",
      ["Cookie", `${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)} `],
    ],
    [
      "HTAB Cookie separator",
      ["Cookie", `unrelated=present;\t${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`],
    ],
    [
      "multiple-space Cookie separator",
      ["Cookie", `unrelated=present;  ${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`],
    ],
    [
      "missing Cookie separator space",
      ["Cookie", `unrelated=present;${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`],
    ],
    [
      "malformed Cookie pair separator",
      ["Cookie", `unrelated; ${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`],
    ],
    [
      "duplicate non-trusted Cookie name",
      ["Cookie", `unrelated=one; unrelated=two; ${OPERATOR_SESSION_COOKIE_NAME}=${"A".repeat(43)}`],
    ],
  ])("rejects %s", (_name, rawHeaders) => {
    expect(() =>
      extractOpaqueAuthenticationCookie(rawHeaders, OPERATOR_SESSION_COOKIE_NAME),
    ).toThrowError("invalid operator authentication cookie");
  });

  it("describes fixed host-only transaction/session cookies and deterministic clearing", () => {
    const encoded = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s";
    const bearer = parseOpaqueAuthenticationBearer(encoded);

    try {
      expect(operatorTransactionCookie(bearer)).toEqual({
        name: OPERATOR_TRANSACTION_COOKIE_NAME,
        options: {
          httpOnly: true,
          maxAge: 600,
          path: "/",
          sameSite: "lax",
          secure: true,
        },
        value: encoded,
      });
      expect(operatorSessionCookie(bearer)).toEqual({
        name: OPERATOR_SESSION_COOKIE_NAME,
        options: {
          httpOnly: true,
          maxAge: 28_800,
          path: "/",
          sameSite: "strict",
          secure: true,
        },
        value: encoded,
      });
      expect(clearedOperatorTransactionCookie()).toEqual({
        name: OPERATOR_TRANSACTION_COOKIE_NAME,
        options: {
          expires: new Date(0),
          httpOnly: true,
          maxAge: 0,
          path: "/",
          sameSite: "lax",
          secure: true,
        },
        value: "",
      });
      expect(clearedOperatorSessionCookie()).toEqual({
        name: OPERATOR_SESSION_COOKIE_NAME,
        options: {
          expires: new Date(0),
          httpOnly: true,
          maxAge: 0,
          path: "/",
          sameSite: "strict",
          secure: true,
        },
        value: "",
      });
    } finally {
      disposeOpaqueAuthenticationBearer(bearer);
    }
  });

  it("requires the exact trusted Origin before every unsafe request", () => {
    expect(() =>
      requireTrustedOriginForUnsafeRequest("GET", undefined, "https://ops.example.test"),
    ).not.toThrow();
    expect(() =>
      requireTrustedOriginForUnsafeRequest(
        "POST",
        "https://ops.example.test",
        "https://ops.example.test",
        ["Origin", "https://ops.example.test"],
      ),
    ).not.toThrow();

    for (const origin of [
      undefined,
      "https://attacker.example.test",
      ["https://ops.example.test"],
    ]) {
      expect(() =>
        requireTrustedOriginForUnsafeRequest("DELETE", origin, "https://ops.example.test"),
      ).toThrowError("operator authentication request origin is invalid");
    }
  });
});
