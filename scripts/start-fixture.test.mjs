import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { simulate } from "./simulated-docker.mjs";

const FOREIGN = { id: "f".repeat(64), name: "another-job", running: true, labels: ["universe.ci.fixture=another"] };
const daemonWith = (settings = {}) => ({ containers: [{ ...FOREIGN }], removed: [], calls: [], ...settings });
const names = (daemon) => daemon.containers.map(({ name }) => name);
const count = (daemon, ...verbs) => daemon.calls.filter((verb) => verbs.includes(verb)).length;

for (const kind of ["mysql", "postgres", "redis"]) {
  const { sanitizedIdentity, startFixture } = await import(`../portable-${kind}-fixture/lib.mjs`);
  const start = (daemon, name = "box") => startFixture("linux", name, ["image"], {
    owner: "mine",
    docker: (_platform, args) => simulate(daemon, args)
  });

  test(`${kind}: a name held by another job fails at once and leaves that job's container alone`, () => {
    const daemon = daemonWith();
    assert.throws(() => start(daemon, FOREIGN.name), /already in use by container/);
    assert.deepEqual(daemon.containers, [FOREIGN]);
    assert.equal(count(daemon, "create", "run"), 1);
    assert.equal(count(daemon, "rm"), 0);
  });

  test(`${kind}: a permission error fails at once with its own message and removes nothing`, () => {
    const daemon = daemonWith({ createError: "permission denied while trying to connect to the docker API at unix:///run/docker.sock" });
    assert.throws(() => start(daemon), /permission denied while trying to connect/);
    assert.equal(count(daemon, "create", "run"), 1);
    assert.equal(count(daemon, "rm"), 0);
  });

  test(`${kind}: a start that fails for another reason is not tried again and leaves nothing behind`, () => {
    for (const startError of ["Error response from daemon: OCI runtime create failed: permission denied", "Error response from daemon: failed to start shim: listen unix /run/shim.sock: bind: address already in use"]) {
      const daemon = daemonWith({ startError });
      assert.throws(() => start(daemon), (error) => error.message.includes(startError));
      assert.equal(count(daemon, "create", "run"), 1);
      assert.deepEqual(daemon.containers, [FOREIGN]);
    }
  });

  test(`${kind}: a busy port is given up, and only its own leftover is removed`, () => {
    const daemon = daemonWith({ busyPorts: 1 });
    start(daemon);
    assert.deepEqual(names(daemon), [FOREIGN.name, "box"]);
    assert.equal(daemon.containers[1].running, true);
    assert.deepEqual(daemon.removed, ["box"]);
  });

  test(`${kind}: five busy ports fail, and all its own leftovers are removed`, () => {
    const daemon = daemonWith({ busyPorts: 9 });
    assert.throws(() => start(daemon), /address already in use/);
    assert.equal(count(daemon, "create", "run"), 5);
    assert.deepEqual(daemon.containers, [FOREIGN]);
    assert.deepEqual(daemon.removed, Array(5).fill("box"));
  });

  test(`${kind}: a job id of 75 more characters still gives each runner its own name`, () => {
    const job = { GITHUB_RUN_ID: "53125253513", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: `test_${"a".repeat(75)}` };
    const on = (RUNNER_NAME, more = {}) => sanitizedIdentity({ ...job, RUNNER_NAME, ...more }, "0");
    const all = [on("universe-8"), on("universe-9"), on("universe-9", { GITHUB_JOB: `${job.GITHUB_JOB}b` }), on("universe-9", { GITHUB_RUN_ATTEMPT: "2" }), on(`${"r".repeat(60)}-1`), on(`${"r".repeat(60)}-2`)];
    assert.equal(new Set(all).size, all.length);
    assert.match(all[0], /^53125253513-1-test_a+-[0-9a-f]{12}-0-universe-8$/);
  });

  test(`${kind}: names stay within 90 characters and differ on every start`, () => {
    const long = { GITHUB_RUN_ID: "1".repeat(40), GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "j".repeat(200), RUNNER_NAME: "R n".repeat(50) };
    assert.notEqual(sanitizedIdentity(long), sanitizedIdentity(long));
    assert.match(sanitizedIdentity(long), /^[a-z0-9][a-z0-9_.-]{1,89}$/);
    assert.throws(() => sanitizedIdentity({}), /identity is unavailable/);
  });

  // The steps as the runner runs them: two processes, a docker command on the
  // PATH, and the saved state handed over as STATE_ and the exact saved name.
  const job = async (context, settings) => {
    const directory = mkdtempSync(path.join(tmpdir(), "fixture-test-"));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    context.after(() => server.close());
    const file = (name, text) => {
      const target = path.join(directory, name);
      if (text !== undefined) writeFileSync(target, text, { mode: 0o755 });
      return target;
    };
    const pairs = (name) => Object.fromEntries(readFileSync(file(name), "utf8").split("\n").filter(Boolean).map((line) => line.split(/=(.*)/s, 2)));
    const daemon = () => JSON.parse(readFileSync(file("daemon.json"), "utf8"));
    file("daemon.json", JSON.stringify(daemonWith({ port: server.address().port, ...settings })));
    file("docker", `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("simulated-docker.mjs", import.meta.url))}" "$@"\n`);
    const step = (script, env = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL(`../portable-${kind}-fixture/${script}.mjs`, import.meta.url))], {
        env: {
          PATH: `${directory}:${process.env.PATH}`, SIMULATED_DOCKER: file("daemon.json"),
          GITHUB_STATE: file("state"), GITHUB_OUTPUT: file("output"),
          GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "tests", RUNNER_NAME: "universe-8",
          INPUT_IMAGE: "image@sha256:0", INPUT_DATABASE: "ci", INPUT_PASSWORD: "p", INPUT_ROOT_PASSWORD: "r", ...env
        }
      });
      let log = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { log += data; });
      child.on("close", (code, signal) => resolve({ code, signal, log }));
    });
    for (const name of ["state", "output"]) file(name, "");
    const main = await step("main");
    const before = daemon();
    const post = await step("post", Object.fromEntries(Object.entries(pairs("state")).map(([name, value]) => [`STATE_${name}`, value])));
    assert.equal(post.code, 0, post.log);
    return { main, before, after: daemon(), output: pairs("output") };
  };

  test(`${kind}: the step publishes its container and the step after the job removes it`, async (context) => {
    const { main, before, after, output } = await job(context, { busyPorts: 1 });
    assert.equal(main.code, 0, main.log);
    assert.match(output.container, new RegExp(`^universe-ci-${kind}-42-1-tests-[0-9a-f]{12}-universe-8$`));
    assert.deepEqual(names(before), [FOREIGN.name, output.container]);
    assert.equal(output.port, String(before.port));
    assert.deepEqual(after.containers, [FOREIGN]);
  });

  test(`${kind}: a start that fails half way is cleaned up`, async (context) => {
    const { main, after } = await job(context, { startError: "Error response from daemon: no space left on device" });
    assert.equal(main.code, 1);
    assert.match(main.log, /::error::docker exited with \d+: .*no space left on device/);
    assert.deepEqual(after.containers, [FOREIGN]);
  });

  test(`${kind}: a job cancelled while the service starts is cleaned up`, async (context) => {
    const { main, before, after } = await job(context, { stopCaller: ["exec", "SIGINT"] });
    assert.equal(main.signal, "SIGINT");
    assert.equal(before.containers.length, 2);
    assert.deepEqual(after.containers, [FOREIGN]);
  });

  test(`${kind}: a job killed before it could read the id is cleaned up`, async (context) => {
    const { main, before, after } = await job(context, { stopCaller: ["create", "SIGKILL"] });
    assert.equal(main.signal, "SIGKILL");
    assert.equal(before.containers.length, 2);
    assert.deepEqual(after.containers, [FOREIGN]);
  });
}
