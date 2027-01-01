import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { promises as dns } from "node:dns";
import net from "node:net";


export const DOCKER_MIN_VERSION = "29.9.3";
/** Minimum pin; kept as DOCKER_VERSION so existing imports keep working. */
export const DOCKER_VERSION = DOCKER_MIN_VERSION;

export function versionGte(have, need) {
  const parse = (value) => String(value).split(".").map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const a = parse(have);
  const b = parse(need);
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return true;
}

export function assertDockerMeetsPin(version, pin = DOCKER_MIN_VERSION) {
  if (!versionGte(version, pin)) {
    throw new Error(`Expected Docker ${pin} or newer, received ${version}`);
  }
}

/** The value in characters Docker accepts in a name. Only a value that is too long is cut, and then a hash of all of it is added. */
function namePart(value, max) {
  const text = String(value ?? "");
  const clean = text.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 13)}-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
}

/**
 * The part of the container name that belongs to this one start. Several
 * runners share a Docker daemon, so the runner name always stays in it. It
 * stays last, because host cleanup reads it from the end of the name. The
 * random part keeps two starts apart even when everything else is equal. At
 * most 90 characters.
 */
export function sanitizedIdentity(environment = process.env, random = randomBytes(6).toString("hex")) {
  const run = [
    namePart(environment.GITHUB_RUN_ID, 16),
    namePart(environment.GITHUB_RUN_ATTEMPT, 4),
    namePart(environment.GITHUB_JOB, 24)
  ].join("-");
  const runner = namePart(environment.RUNNER_NAME, 30);
  if (`${run}${runner}`.replace(/-/g, "").length === 0) {
    throw new Error("GitHub Actions run identity is unavailable");
  }
  return `${run}-${random}-${runner}`;
}

export function requiredInput(name, environment = process.env) {
  const value = environment[`INPUT_${name.toUpperCase()}`]?.trim();
  if (!value) throw new Error(`Missing required input: ${name}`);
  return value;
}

export function validateFixtureInputs(inputs) {
  if (!inputs.image.includes("@sha256:")) throw new Error("PostgreSQL image must be pinned by sha256 digest");
  if (!/^[A-Za-z0-9_]{1,63}$/.test(inputs.database)) throw new Error("Database name is invalid");
  if (!/^[A-Za-z0-9_]{1,63}$/.test(inputs.user)) throw new Error("Database user is invalid");
  if (inputs.user.toLowerCase() === "postgres") throw new Error("The fixture user must not be postgres");
  validateConnectionHost(inputs.connectionHost);
}

export function validateConnectionHost(connectionHost) {
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(connectionHost)) throw new Error("Connection host is invalid");
}

export function command(program, args, options = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"]
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !options.allowFailure) {
    const detail = options.capture ? `: ${(result.stderr || result.stdout).trim()}` : "";
    throw new Error(`${program} exited with ${result.status}${detail}`);
  }
  return result;
}

export function dockerCommand(platform, args, options = {}) {
  if (platform !== "linux") throw new Error(`Unsupported runner platform: ${platform}`);
  return command("docker", args, options);
}

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const OWNER_LABEL = "universe.ci.fixture";
const PORT_TAKEN = /\b(?:tcp[46]?|port)\b[^\n]*address already in use|port is already allocated/i;

/** A random mark for the containers of this one step, saved before the first one is created. */
export function newOwner() {
  return randomBytes(16).toString("hex");
}

/**
 * Start the fixture, on another port when the chosen one is taken, and return
 * the id of its container.
 *
 * A rootless daemon picks the host port inside its own network, where it
 * cannot see what else the machine uses, so the port it picks can be in use.
 * Docker picks a new one on every start. Any other failure is reported at once.
 *
 * Creating and starting are two calls, so the id is known, and saved through
 * `created`, before anything can fail. Only that id is ever removed: a name
 * that is already taken belongs to another job.
 */
export function startFixture(platform, container, args, { owner, created = () => {}, attempts = 5, docker = dockerCommand } = {}) {
  const options = { capture: true, allowFailure: true };
  const failure = (result) => new Error(`docker exited with ${result.status}: ${(result.stderr || result.stdout || "").trim()}`);
  for (let attempt = 1; ; attempt += 1) {
    const create = docker(platform, ["create", "--name", container, "--label", `${OWNER_LABEL}=${owner}`, ...args], options);
    if (create.status !== 0) throw failure(create);
    const id = create.stdout.trim().split("\n").at(-1);
    if (!CONTAINER_ID.test(id)) throw new Error(`Docker did not report a container id for ${container}`);
    created(id);
    const start = docker(platform, ["start", id], options);
    if (start.status === 0) return id;
    docker(platform, ["rm", "--force", id], options);
    if (attempt >= attempts || !PORT_TAKEN.test(start.stderr || start.stdout || "")) throw failure(start);
    console.log(`The port Docker chose for ${container} is in use; trying another (${attempt} of ${attempts})`);
  }
}

/**
 * Remove what this step created, and nothing else: the saved container id,
 * and any container with this step's own mark, for a step that was stopped
 * before it could save the id.
 */
export function removeFixture(platform, { id, owner }, docker = dockerCommand) {
  const options = { capture: true, allowFailure: true };
  const own = new Set(CONTAINER_ID.test(id ?? "") ? [id] : []);
  if (owner) {
    const marked = docker(platform, ["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${OWNER_LABEL}=${owner}`], options);
    for (const line of (marked.stdout || "").split("\n")) if (CONTAINER_ID.test(line)) own.add(line);
  }
  for (const container of own) {
    const removal = docker(platform, ["rm", "--force", container], options);
    if (removal.status !== 0 && !/no such container/i.test(removal.stderr || "")) {
      console.log(`::warning::Fixture container ${container} was not removed: ${(removal.stderr || "").trim()}`);
    }
  }
}

export function appendCommandValue(path, name, value) {
  if (!path) throw new Error(`GitHub command file is unavailable for ${name}`);
  appendFileSync(path, `${name}=${value}\n`, "utf8");
}

/**
 * The address of the Docker bridge as seen from a container on it. When the
 * runner itself is a container, the host's published ports are reached
 * through this gateway (or through `host.docker.internal`, which maps to it
 * on a daemon started with `host-gateway`), never through the container's
 * own loopback.
 */
export function dockerBridgeGateway(platform) {
  const result = dockerCommand(platform, [
    "network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"
  ], { capture: true, allowFailure: true });
  const gateway = result.status === 0 ? result.stdout.trim() : "";
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(gateway) ? gateway : null;
}

/**
 * The hosts a caller may reach the fixture through, in the order they are
 * tried. An explicit `connection_host` is used as given and nothing else is
 * tried, so a caller that names the wrong topology fails loudly. `auto`
 * tries the runner's own loopback first (a runner running natively on the
 * Docker host), then the bridge gateway and `host.docker.internal` (a runner
 * that is itself a container).
 */
export function hostCandidates(requested, platform) {
  if (requested && requested !== "auto") return [requested];
  const candidates = ["127.0.0.1"];
  const gateway = dockerBridgeGateway(platform);
  if (gateway) candidates.push(gateway);
  candidates.push("host.docker.internal");
  return candidates;
}

export function tcpReachable(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Wait until one of the candidate hosts accepts a TCP connection on the
 * published port and return that host. The fixture is already healthy inside
 * its container when this runs, so this proves the caller's route to it.
 */
/**
 * A name that answered is published as the address it resolved to. A
 * containerized runner resolves `host.docker.internal` through the engine's
 * embedded DNS, and that lookup is what intermittently fails later, inside the
 * tests, with EAI_AGAIN or a hook timeout. The route was proved once, to an
 * address; the address is what every later connection gets.
 */
export async function publishedAddress(host, port) {
  if (net.isIP(host)) return host;
  try {
    const { address } = await dns.lookup(host, { family: 4 });
    if (await tcpReachable(address, port)) return address;
  } catch {
    /* fall through: the name answered and is published as given */
  }
  return host;
}

export async function selectReachableHost(candidates, port, attempts = 60, service = "fixture") {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    for (const host of candidates) {
      if (await tcpReachable(host, port)) return publishedAddress(host, port);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${service} did not accept TCP connections on any of ${candidates.map((host) => `${host}:${port}`).join(", ")}`);
}

export async function waitForTcp(host, port, attempts = 60) {
  await selectReachableHost([host], port, attempts, "PostgreSQL fixture");
}

export async function waitForPostgres(platform, container, database, user, attempts = 300) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = dockerCommand(platform, [
      "exec", container, "pg_isready", "--host=127.0.0.1", `--username=${user}`, `--dbname=${database}`
    ], { capture: true, allowFailure: true });
    if (result.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`PostgreSQL fixture ${container} did not become healthy`);
}
