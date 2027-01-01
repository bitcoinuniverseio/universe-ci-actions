// A Docker client for the fixture tests, with its daemon kept in one JSON file.
// It knows only what the fixtures use, and answers with the words and exit
// codes of the real client. `docker run` is here to run these tests against
// versions of the fixtures that still used it.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const PORT_TAKEN = "Error response from daemon: error while calling RootlessKit PortManager.AddPort(): listen tcp4 127.0.0.1:33648: bind: address already in use";

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const fail = (status, stderr) => ({ status, stdout: "", stderr });

/** `daemon`: containers, removed, calls, and the failures to play: busyPorts, createError, startError, stopCaller, port. */
export function simulate(daemon, args) {
  const [verb, ...rest] = args;
  daemon.calls.push(verb);
  const value = (flag) => rest[rest.indexOf(flag) + 1];
  const find = (ref) => daemon.containers.find(({ id, name }) => ref === id || ref === name);

  const create = (failed) => {
    if (daemon.createError) return fail(failed, daemon.createError);
    const name = value("--name");
    const holder = find(name);
    if (holder) return fail(failed, `Error response from daemon: Conflict. The container name "/${name}" is already in use by container "${holder.id}". You have to remove (or rename) that container to be able to reuse that name.`);
    const id = randomBytes(32).toString("hex");
    daemon.containers.push({ id, name, running: false, labels: rest.filter((_, at) => rest[at - 1] === "--label") });
    return ok(`${id}\n`);
  };
  const start = (id, failed) => {
    if (daemon.startError) return fail(failed, daemon.startError);
    if (daemon.busyPorts > 0) {
      daemon.busyPorts -= 1;
      return fail(failed, PORT_TAKEN);
    }
    find(id).running = true;
    return ok(`${id}\n`);
  };

  switch (verb) {
    case "version": return ok("29.9.3\n");
    case "network": return ok("\n");
    case "create": return create(1);
    case "start": return start(rest[0], 1);
    case "run": {
      const created = create(125);
      if (created.status !== 0) return created;
      const started = start(created.stdout.trim(), 125);
      return started.status === 0 ? created : { ...started, stdout: created.stdout };
    }
    case "port": return ok(`127.0.0.1:${daemon.port}\n`);
    case "exec": return ok("PONG\n");
    case "ps": {
      const label = value("--filter").replace(/^label=/, "");
      return ok(daemon.containers.filter(({ labels }) => labels.includes(label)).map(({ id }) => `${id}\n`).join(""));
    }
    case "rm": {
      const container = find(rest.at(-1));
      if (!container) return fail(1, `Error response from daemon: No such container: ${rest.at(-1)}`);
      daemon.containers = daemon.containers.filter((other) => other !== container);
      daemon.removed.push(container.name);
      return ok(`${rest.at(-1)}\n`);
    }
    default: throw new Error(`The simulated Docker client does not know ${verb}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.env.SIMULATED_DOCKER;
  const daemon = JSON.parse(readFileSync(file, "utf8"));
  const result = simulate(daemon, process.argv.slice(2));
  writeFileSync(file, JSON.stringify(daemon));
  // A cancelled job: the step is gone before it can read this answer.
  if (daemon.stopCaller?.[0] === process.argv[2]) process.kill(process.ppid, daemon.stopCaller[1]);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
