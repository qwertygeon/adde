import { access } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import {
  __registerSessionManagerForCleanup,
  cleanupV2TmpRoots,
  makeV2TmpRoots,
  type V2TmpRoots,
} from "./v2-fixtures.js";

let roots: V2TmpRoots;

afterEach(() => {
  cleanupV2TmpRoots(roots);
});

it("keeps the vault available until the registered manager finishes shutting down", () => {
  roots = makeV2TmpRoots();
  __registerSessionManagerForCleanup({
    async shutdown() {
      await expect(access(roots.vaultRoot)).resolves.toBeUndefined();
    },
  });
});
