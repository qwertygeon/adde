import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";

// 자원 정리 변경을 승인한 시험마다 경로와 파일 전체를 고정한다.
const approvedHashes = new Map([
  [
    "test/helpers/v2-fixtures.ts",
    "11fab87bfdcce1dab087cb761c0ca39980577ab1c70832d982f1caafbf5df874",
  ],
  [
    "test/integration/logs-follow-spawn.test.ts",
    "9c03f2ce15c4c3287753598450f4ba052efd84167a7b3eaaaabba529edc7fe01",
  ],
  [
    "test/integration/notices-restart-spawn.test.ts",
    "7acb4c08bb0799c272944f2c215f9e5edf5c67976c934bab62aa6f1acc92c316",
  ],
  [
    "test/integration/resume-spawn.test.ts",
    "56be5141c68e4e2455bf4d75a71769267c2d114e5bb9bc8921ce7a85045221b5",
  ],
  [
    "test/integration/stop-reservation-spawn.test.ts",
    "51de5180e5bd052afa94681d2a5193d84370ece91d044a29729f908d5b8b0d00",
  ],
  [
    "test/integration/boot-report-spawn.test.ts",
    "37f7053a10c726c8eb9754b0dfa4ea84f6d18eb0aeaa9c176073325f3180dc26",
  ],
  [
    "test/integration/engine-present-signal-spawn.test.ts",
    "eac3479db8658b8519d02a5da0021a47e31040a66a03ed3521592137df7d7540",
  ],
  [
    "test/integration/daemon-liveness-spawn.test.ts",
    "49b44874ef30d560be8183f7000938e8ceb3eaaa52d54e4ca933de34a83cb16a",
  ],
  [
    "test/integration/daemon-liveness-scope-spawn.test.ts",
    "4ba270dbefcc05242280a4dc6e7fce7f7f6c33f67ab5ae8c2255301281cfee23",
  ],
  [
    "test/integration/daemon-startup-shutdown-spawn.test.ts",
    "add669d7a207423b4337f88c7bf35ac22ff86b27ce1a8e2b3480d2d5e0e291fc",
  ],
  [
    "test/engines/lifecycle.test.ts",
    "db7b6fa7b096bcbeb0b1d7aa347f3b777e4907d64b18b28904a6e3bc7db072e0",
  ],
  [
    "test/engines/spawn.test.ts",
    "b6b43eadfb4b6588e77f2fd7921ca6d8e2a16371d3bfcb93a1b2d1539ed15669",
  ],
  ["test/core/launchd.test.ts", "61943dc9a1e8fd60eb8c1f4a6b4f1be9d139b782f7a026b21b8285acdb0bd30c"],
  [
    "test/cli/status-full-set-judgment.test.ts",
    "13f24eb2c3e9c75570f733c240b741482b9e2267d3759bfecff8a5b11de1bacf",
  ],
  [
    "test/cli/status-daemon-state.test.ts",
    "8c941ccdfde45c650e73e0f271711f74e7b3b80210fd60eee1462a254c3e9869",
  ],
  [
    "test/cli/status-warnings.test.ts",
    "83aa3f0ba8f0349510a410848499d9508c1fac414c944b6db4e8fb6af911af15",
  ],
  ["test/core/queue.test.ts", "f006ffdbb17445b4c474188ba51e94811238cc44b0332c41a5edaa1f6393b4df"],
  [
    "test/core/queue-safety.test.ts",
    "d437aedef605d4896e3a401c6097f988082e8f6e60a0d85882e75a670598e252",
  ],
  [
    "test/core/update-check.test.ts",
    "2b0e9b6151e0f7eb8f53e16e42f81c7ae8657e41e8de4da9653d449b9df45e62",
  ],
  [
    "test/shared/fs-atomic.test.ts",
    "4a777173ac9f200d296ea090adeacda2f1be0e6559d229e142f0f3edac69f646",
  ],
  [
    "test/shared/log-rotate.test.ts",
    "7d697dc0f76780664d7006a8c17bc30ee6969e03fa794f3e19fe082c46a3a3cd",
  ],
  ["test/cli/alias.test.ts", "0a6bfe2b144a74dd3f8d23f41465b4151310747b65759bff8ae6518e696cab99"],
  [
    "test/cli/logs-bad-count.test.ts",
    "ee370fd20ae912793a35e64eab13b47038eb074870c5426ac691521e9374a2a5",
  ],
  [
    "test/cli/logs-engine-message.test.ts",
    "a828d6ef0d5efd3560de625af06df9b86187d5b43ec4907eba0f710b5b4bb48e",
  ],
  [
    "test/integration/logs-follow.test.ts",
    "a11140e0719cc48b9240ebb731f732ad9079d1aa0a3a1710eea92fa20310987c",
  ],
  [
    "test/core/retention-sweep.test.ts",
    "473a890a3b6ebf0cc1a086f06023eb107daa8738a9b15d2f526bad91e94f7d37",
  ],
  [
    "test/integration/retention-move.test.ts",
    "83073dce94441b3fb9b46502d7a9f9b0662b6fa8977b225be1edc346d4e03018",
  ],
  [
    "test/workflow/license-gate.test.ts",
    "5e73ad2d9cb8a1b3c3e22c0211deeaa29ed4558a3652f836e86b53d40c36490d",
  ],
  [
    "test/workflow/storage-sql-check.test.ts",
    "55fdd7ce1a259c5e06f584f6a5ca21ecc00412b326bd157b54850847df960e81",
  ],
  [
    "test/record/sync-provider.test.ts",
    "ed5b85a136a78f2730a0b78478d7533fbde81aa425951a7b0395fad21921bbe4",
  ],
  [
    "test/cli/project-safe-defaults.test.ts",
    "4f38e1db0f85404ecf95091420ea5a4ee3843a9a66ec7a5ca1ad586705a3af02",
  ],
  [
    "test/cli/up-json-secret-mask.test.ts",
    "79937ee1c680cc00bb21892f2573a8eee9205b75c3897326f03a3a6ad5e558e5",
  ],
  [
    "test/integration/boot-notices.test.ts",
    "0190fe77db8f6b6ed45b8d3fbf506303cc0397ba86d7d8211e7545e9af8a5a9c",
  ],
  [
    "test/integration/file-mode-wiring.test.ts",
    "6923917869fa56ba0fffbe140a685ac2978bb3f9be783ebcc17e5d8688bb1c5e",
  ],
  [
    "test/core/liveness.test.ts",
    "4e1087fe8904d9c4bbe1287f9a0727f5a7680d0a293ae25145cad12d4cebbc85",
  ],
  [
    "test/engines/acp-parity.test.ts",
    "a225522f8619d83718b77709deecbbcc437a604fb7867d3259508a5f458f7932",
  ],
  [
    "test/engines/acp-permission-tiers.test.ts",
    "3ac06c90a5716b5c7dcfdafdcc25d125a19a6dbf7b2661805402df24c779010f",
  ],
  [
    "test/engines/handshake-cleanup.test.ts",
    "62947574634e907285c1b1766a4033d2d8f3f56d2bd7728627865714cd311d57",
  ],
  [
    "test/integration/factory-reset.test.ts",
    "f412dfa7e471f83f17b367b3b11dfb74b3e4b6c7d86cebe9dc97a95a75dee4e2",
  ],
  [
    "test/integration/turn-abort-surfacing.test.ts",
    "e342052af269d94fe445fc91bbbbb9136b3a502c28d88875078e4a2f5f2cb119",
  ],
]);
const root = new URL("../../", import.meta.url);

function isNonExecutableFile(stat: Stats | undefined): boolean {
  return stat !== undefined && stat.isFile() && (stat.mode & 0o111) === 0;
}

function fileHash(source: URL | number): string {
  return createHash("sha256").update(readFileSync(source)).digest("hex");
}

function matchesCleanupFile(source: URL, approved: string, baseline?: string): boolean {
  if (!isNonExecutableFile(lstatSync(source, { throwIfNoEntry: false }))) return false;

  // 경로가 바뀌어도 링크 추적과 FIFO 대기를 막고 실제로 읽을 파일의 모드를 확인한다.
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!isNonExecutableFile(fstatSync(fd))) return false;
    const hash = fileHash(fd);
    return hash === approved || hash === baseline;
  } finally {
    closeSync(fd);
  }
}

export function isApprovedTestResourceCleanup(path: string): boolean {
  const approved = approvedHashes.get(path);
  return approved !== undefined && matchesCleanupFile(new URL(path, root), approved);
}

/** SC-065에서 정리 경로의 원본과 승인본에 같은 파일 형태 검사를 적용한다. */
export function matchesProtectedTestHash(
  path: string,
  baseline: string,
  directory = root,
): boolean {
  const source = new URL(path, directory);
  const approved = approvedHashes.get(path);
  if (approved !== undefined) return matchesCleanupFile(source, approved, baseline);
  return existsSync(source) && fileHash(source) === baseline;
}
