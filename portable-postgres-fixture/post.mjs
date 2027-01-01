import process from "node:process";
import { removeFixture } from "./lib.mjs";

// The runner keeps the case of a saved name: `owner` arrives as STATE_owner.
const { STATE_platform: platform, STATE_container_id: id, STATE_owner: owner } = process.env;

try {
  if (owner && platform === "linux") removeFixture(platform, { id, owner });
} catch (error) {
  console.error(`::error::Portable PostgreSQL cleanup failed: ${error.message}`);
  process.exitCode = 1;
}
