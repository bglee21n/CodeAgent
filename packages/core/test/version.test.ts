import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/version.js";

const manifest = (relative: string): { version: string } =>
  JSON.parse(readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8")) as {
    version: string;
  };

describe("VERSION", () => {
  it.each(["../../../package.json", "../package.json", "../../cli/package.json", "../../eval/package.json"])(
    "%s 의 version 과 같다",
    (relative) => {
      expect(manifest(relative).version).toBe(VERSION);
    },
  );
});
