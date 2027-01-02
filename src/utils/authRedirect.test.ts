import assert from "node:assert/strict";
import test from "node:test";
import { confirmRedirectUrl } from "./authRedirect.ts";

const origin = "https://hackdex.app";
const target = (next: string | null) => confirmRedirectUrl(next, origin).href;

test("next keeps its query string and hash", () => {
  assert.equal(target("/hack/demo?edit=1"), "https://hackdex.app/hack/demo?edit=1");
  assert.equal(target("/faq#recommended-emulators"), "https://hackdex.app/faq#recommended-emulators");
});

test("paths with and without a leading slash both work", () => {
  assert.equal(target("/account/update-password"), "https://hackdex.app/account/update-password");
  assert.equal(target("account/update-password"), "https://hackdex.app/account/update-password");
});

test("a missing next goes to the account page", () => {
  assert.equal(target(null), "https://hackdex.app/account");
  assert.equal(target(""), "https://hackdex.app/account");
});

test("next can't send the user to another site", () => {
  for (const next of ["//evil.example", "/\\evil.example", "https://evil.example/x", "http:evil.example"]) {
    assert.equal(confirmRedirectUrl(next, origin).origin, origin, next);
  }
});
