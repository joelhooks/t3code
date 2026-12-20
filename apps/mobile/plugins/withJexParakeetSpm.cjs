"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { withPodfile, withXcodeProject } = require("expo/config-plugins");

const repository = "https://github.com/FluidInference/FluidAudio.git";
const source = "JexParakeetEngine.swift";

function linkParakeet(project) {
  const app = project.getTarget("com.apple.product-type.application");
  if (!app) throw new Error("Parakeet requires an iOS application target.");
  const { firstProject } = project.getFirstProject();
  const objects = project.hash.project.objects;

  function reference(isa, refs, matches, fields, comment) {
    const section = (objects[isa] ??= {});
    const existing = refs.find(({ value }) => matches(section[value]));
    const id = existing?.value ?? project.generateUuid();
    section[id] = { isa, ...fields };
    section[id + "_comment"] = comment;
    if (!existing) refs.push({ value: id, comment });
    return id;
  }

  const packageId = reference(
    "XCRemoteSwiftPackageReference",
    (firstProject.packageReferences ??= []),
    (ref) => ref?.repositoryURL?.replaceAll('"', "") === repository,
    {
      repositoryURL: JSON.stringify(repository),
      requirement: { kind: "exactVersion", version: "0.18.5" },
      traits: [],
    },
    'XCRemoteSwiftPackageReference "FluidAudio"',
  );
  const productId = reference(
    "XCSwiftPackageProductDependency",
    (app.target.packageProductDependencies ??= []),
    (ref) => ref?.package === packageId && ref.productName === "FluidAudio",
    { package: packageId, productName: "FluidAudio" },
    "FluidAudio",
  );
  reference(
    "PBXBuildFile",
    project.pbxFrameworksBuildPhaseObj(app.uuid).files,
    (file) => file?.productRef === productId,
    { productRef: productId },
    "FluidAudio in Frameworks",
  );
  project.addSourceFile(source, { target: app.uuid }, firstProject.mainGroup);
}

module.exports = function withJexParakeetSpm(config) {
  withPodfile(config, (cfg) => {
    // xcodeproj 1.27 discards unknown fields on save, restoring FluidAudio's default traits.
    const guard = "require_relative './JexPackageTraits'";
    if (!cfg.modResults.contents.includes(guard)) {
      cfg.modResults.contents = guard + "\n" + cfg.modResults.contents;
    }
    return cfg;
  });
  return withXcodeProject(config, (cfg) => {
    for (const file of [source, "JexPackageTraits.rb"]) {
      fs.copyFileSync(
        path.join(__dirname, file),
        path.join(cfg.modRequest.platformProjectRoot, file),
      );
    }
    linkParakeet(cfg.modResults);
    return cfg;
  });
};
module.exports.linkParakeet = linkParakeet;
