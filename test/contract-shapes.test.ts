// The 2.6.7 RPC boundary rejects error bodies raised by handlers: live probes
// on a non-repo folder answered 400 SchemaError (GUI bridge) and 500
// rpc.internal (HTTP route) for both not_repo and failed bodies, regardless of
// what the errors map declared - so the contract carries NO errors channel and
// handlers answer "no repository" / bad-input cases with schema-valid bodies
// (status.isRepo false, ok:false + output, empty lists). This pin keeps that
// invariant visible if an errors map ever comes back: it would silently turn
// every not_repo answer into a boundary failure again.
import assert from "node:assert/strict";

import { GitControl } from "../src/rpc.ts";

const methods = (GitControl as unknown as { methods: Record<string, { input?: unknown; output?: unknown; errors?: unknown }> })
  .methods;

const names = Object.keys(methods);
assert.ok(names.length >= 20, "the contract still declares its method set");
for (const name of names) {
  const m = methods[name]!;
  assert.equal(
    m.errors,
    undefined,
    `${name} declares an errors channel - the boundary rejects every body it would carry`,
  );
  assert.ok(m.output, `${name} declares an output shape`);
}

console.log(
  "contract-shapes test: OK — no method declares an errors channel; the boundary-safe bodies (ok:false, isRepo:false, empty lists) are the only failure surface",
);