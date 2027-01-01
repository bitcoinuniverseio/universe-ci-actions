// What the simulated client in start-fixture.test.mjs assumes, asked of the
// real Docker daemon. It touches only containers it created itself.
import assert from "node:assert/strict";
import net from "node:net";
import { after, test } from "node:test";
import { dockerCommand, newOwner, removeFixture, sanitizedIdentity, startFixture } from "../portable-redis-fixture/lib.mjs";

const IMAGE = "redis:7.4-alpine@sha256:e7723ff73d963f5cc6d9c4643ea3d989527a402a319239054e9472a7fb9219a2";
const first = newOwner();
const second = newOwner();
const marked = (owner) => dockerCommand("linux", ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=universe.ci.fixture=${owner}`], { capture: true }).stdout.trim();
after(() => [first, second].forEach((owner) => removeFixture("linux", { owner })));

test("a taken name leaves the other container running, and the mark alone finds it again", () => {
  const name = `universe-ci-redis-${sanitizedIdentity()}`;
  const id = startFixture("linux", name, [IMAGE], { owner: first });
  assert.throws(() => startFixture("linux", name, [IMAGE], { owner: second }), /already in use by container/);
  removeFixture("linux", { owner: second });
  assert.equal(marked(first), id);
  dockerCommand("linux", ["exec", id, "true"], { capture: true });
  removeFixture("linux", { owner: first });
  assert.equal(marked(first), "");
});

test("a busy host port is tried five times with a new container each time, and nothing is left", async (context) => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const ids = [];
  assert.throws(() => startFixture("linux", `universe-ci-redis-${sanitizedIdentity()}`, ["--publish", `127.0.0.1:${server.address().port}:6379`, IMAGE], {
    owner: second,
    created: (id) => ids.push(id)
  }), /address already in use|port is already allocated/);
  assert.equal(new Set(ids).size, 5);
  assert.equal(marked(second), "");
});
