import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import { expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const fromExpo = NodeModule.createRequire(require.resolve("expo/package.json"));
const fromPlugins = NodeModule.createRequire(fromExpo.resolve("@expo/config-plugins"));
const { linkParakeet } = require("./withJexParakeetSpm.cjs");

it("keeps one lean FluidAudio product and one bridge on the Expo app after repeated prebuilds", () => {
  const template = NodeChildProcess.execFileSync(
    "tar",
    [
      "-xOf",
      require.resolve("expo/template.tgz"),
      "package/ios/HelloWorld.xcodeproj/project.pbxproj",
    ],
    { encoding: "utf8" },
  );
  const project = fromPlugins("xcode").project("project.pbxproj");
  const parser = fromPlugins("xcode/lib/parser/pbxproj");
  project.hash = parser.parse(template);
  for (let pass = 0; pass < 2; pass++) {
    linkParakeet(project);
    project.hash = parser.parse(project.writeSync());
  }
  const objects = project.hash.project.objects;
  const { firstProject } = project.getFirstProject();
  expect(firstProject.packageReferences).toHaveLength(1);
  const ref = firstProject.packageReferences[0].value;
  expect(objects.XCRemoteSwiftPackageReference[ref]).toMatchObject({
    repositoryURL: '"https://github.com/FluidInference/FluidAudio.git"',
    requirement: { kind: "exactVersion", version: "0.18.5" },
    traits: [],
  });
  const app = project.getTarget("com.apple.product-type.application");
  expect(app.target.packageProductDependencies).toHaveLength(1);
  const product = app.target.packageProductDependencies[0].value;
  expect(objects.XCSwiftPackageProductDependency[product]).toMatchObject({
    package: ref,
    productName: "FluidAudio",
  });
  const frameworks = project.pbxFrameworksBuildPhaseObj(app.uuid).files;
  expect(
    frameworks.filter(({ value }) => objects.PBXBuildFile[value].productRef === product),
  ).toHaveLength(1);
  const sources = project.pbxSourcesBuildPhaseObj(app.uuid).files;
  expect(
    sources.filter(({ comment }) => comment === "JexParakeetEngine.swift in Sources"),
  ).toHaveLength(1);
});
