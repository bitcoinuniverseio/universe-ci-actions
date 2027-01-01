import assert from "node:assert/strict";
import { test } from "node:test";

const TAKEN = "docker: Error response from daemon: error while calling RootlessKit PortManager.AddPort(): listen tcp4 127.0.0.1:33648: bind: address already in use";

for (const kind of ["mysql", "postgres", "redis"]) {
  const { startFixture } = await import(`../portable-${kind}-fixture/lib.mjs`);
  const run = (answers) => {
    const calls = [];
    const docker = (_platform, args) => {
      calls.push(args.slice(0, args[0] === "run" ? 4 : 3));
      return args[0] === "run" ? answers.shift() : { status: 0, stdout: "", stderr: "" };
    };
    return { calls, start: () => startFixture("linux", "box", ["image"], { docker }) };
  };
  const starts = (calls) => calls.filter(([verb]) => verb === "run").length;

  test(`${kind}: a taken port is given up and another one tried`, () => {
    const { calls, start } = run([{ status: 125, stdout: "id", stderr: TAKEN }, { status: 0, stdout: "id", stderr: "" }]);
    start();
    assert.deepEqual(calls, [["run", "--detach", "--name", "box"], ["rm", "--force", "box"], ["run", "--detach", "--name", "box"]]);
  });

  test(`${kind}: any other failure is reported at once`, () => {
    const { calls, start } = run([{ status: 125, stdout: "", stderr: "no such image" }]);
    assert.throws(start, /docker exited with 125: no such image/);
    assert.equal(starts(calls), 1);
  });

  test(`${kind}: it stops after five taken ports`, () => {
    const { calls, start } = run(Array.from({ length: 9 }, () => ({ status: 125, stdout: "", stderr: TAKEN })));
    assert.throws(start, /address already in use/);
    assert.equal(starts(calls), 5);
  });
}
