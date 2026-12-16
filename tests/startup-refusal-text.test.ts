import { describe, expect, it } from "vitest";
import { startupRefusal } from "../src/startup-refusal.js";

const MARKER = "SA1-TEST-MARKER-7f3a";
const START = "The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. ";
const ROUTE =
  "For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, " +
  'give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.';

describe("startup refusal text", () => {
  it("names the set variables, never what they or any other variable hold", () => {
    const env = {
      ENFUSION_PROFILES_FILE: MARKER,
      ENFUSION_WORKBENCH_PORT: MARKER,
      ENFUSION_LANES_FILE: MARKER,
      ENFUSION_WORKBENCH_LANE: MARKER,
      ENFUSION_PROJECT_PATH: MARKER,
    };
    expect(startupRefusal(env)).toBe(
      `${START}Set in the environment: ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE, ENFUSION_WORKBENCH_PORT, ENFUSION_PROFILES_FILE. ${ROUTE}`
    );
  });

  it("with none set, or set empty, lists none", () => {
    expect(startupRefusal({ ENFUSION_LANES_FILE: "" })).toBe(START + ROUTE);
  });
});
