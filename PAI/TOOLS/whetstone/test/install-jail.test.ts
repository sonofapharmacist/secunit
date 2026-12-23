import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../scripts/install-jail.sh", import.meta.url));

describe("install-jail.sh installs wrapper/sudoers only after egress filter is loaded", () => {
  test("syntax is valid bash", () => {
    const res = Bun.spawnSync(["bash", "-n", scriptPath]);
    expect(res.exitCode).toBe(0);
  });

  test("tmpfiles, nftables check, systemd activation, and kernel table check precede wrapper and sudoers", async () => {
    const raw = await Bun.file(scriptPath).text();
    const lines = raw.split("\n").map((l) => (l.trimStart().startsWith("#") ? "" : l));
    const lineOf = (needle: string) => lines.findIndex((l) => l.includes(needle));

    const tmpfiles = lineOf("systemd-tmpfiles --create");
    const nftCheck = lineOf("nft -c -f");
    const enable = lineOf("systemctl enable --now whetstone-egress.service");
    const restart = lineOf("systemctl restart whetstone-egress.service");
    const verifyTable = lineOf("nft list table inet whetstone_egress");
    const wrapperWrite = lineOf(`cat > "$WRAPPER.new"`);
    const wrapperInstall = lineOf(`mv "$WRAPPER.new" "$WRAPPER"`);
    const sudoersInstall = lineOf(`install -o root -g root -m 0440 "$TMP_SUDO" "$SUDOERS"`);

    for (const idx of [tmpfiles, nftCheck, enable, restart, verifyTable, wrapperWrite, wrapperInstall, sudoersInstall]) {
      expect(idx).toBeGreaterThan(0);
    }
    for (const prereq of [tmpfiles, nftCheck, enable, restart, verifyTable]) {
      expect(prereq).toBeLessThan(wrapperWrite);
      expect(prereq).toBeLessThan(wrapperInstall);
      expect(prereq).toBeLessThan(sudoersInstall);
    }
  });
});
