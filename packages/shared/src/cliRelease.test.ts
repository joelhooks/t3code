import { describe, expect, it } from "vite-plus/test";

import { releaseChannelOf } from "./releaseResource.ts";
import {
  CLI_RELEASE_CHANNELS,
  acceptsTrackSwitchRelease,
  cliArchiveTarCommand,
  cliReleaseChannelOf,
  crossesReleaseTrack,
  desktopUpdateChannelOf,
  isRatcodeReleaseVersion,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("keeps Ratcode separate from every upstream feed and track switch", () => {
    const fork = "0.1.17-ratcode.1";
    const nightly = "0.1.17-nightly.20261218.1";
    const preview = "0.1.17-preview.20261218.1";
    const stable = "0.1.17";
    const versions = [
      fork,
      `${nightly}-ratcode.2`,
      `${preview}-ratcode.3`,
      stable,
      nightly,
      preview,
    ];
    const releases = versions.map((version) => ({ tag_name: `v${version}` }));
    for (const version of versions.slice(0, 3)) {
      expect(isRatcodeReleaseVersion(version)).toBe(true);
      expect(cliReleaseChannelOf(version)).toBe("ratcode");
      expect(releaseChannelOf(version)).toBe("ratcode");
      expect(desktopUpdateChannelOf(version)).toBeNull();
      expect(crossesReleaseTrack(fork, version)).toBe(false);
    }
    expect(CLI_RELEASE_CHANNELS).toEqual(["stable", "nightly", "preview"]);
    expect(newestCliReleaseVersion(releases, "ratcode")).toBe(fork);
    for (const upstream of [stable, nightly, preview]) {
      expect(isRatcodeReleaseVersion(upstream)).toBe(false);
      expect(crossesReleaseTrack(fork, upstream)).toBe(true);
      expect(newestCliReleaseVersion(releases, cliReleaseChannelOf(upstream))).toBe(upstream);
    }
    expect(acceptsTrackSwitchRelease(fork, "latest", "0.1.16")).toBe(false);
    expect(acceptsTrackSwitchRelease(stable, "latest", fork)).toBe(false);
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
