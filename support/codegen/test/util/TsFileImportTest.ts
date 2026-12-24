/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

// Saving writes to the filesystem, so the modules it needs are unavailable in the web test bundle
if (typeof window === "undefined") {
    describe("TsFile imports", () => {
        let TsFile: typeof import("#util/TsFile.js").TsFile;
        let fs: typeof import("node:fs");
        let path: typeof import("node:path");
        let temp: string;
        let dir: string;

        before(async () => {
            ({ TsFile } = await import("#util/TsFile.js"));
            fs = await import("node:fs");
            path = await import("node:path");
            temp = (await import("node:os")).tmpdir();
        });

        beforeEach(() => {
            dir = fs.realpathSync(fs.mkdtempSync(path.resolve(temp, "codegen-imports-")));
            fs.writeFileSync(path.resolve(dir, "package.json"), JSON.stringify({ name: "codegen-imports" }));
        });

        afterEach(() => {
            fs.rmSync(dir, { recursive: true, force: true });
        });

        function importsOf(...names: string[]) {
            return importsIn(".ts", names);
        }

        function importsIn(extension: string, names: string[]) {
            const file = new TsFile(path.resolve(dir, "out"));
            file.fileExtension = extension;
            for (const name of names) {
                file.addImport("./a.js", name);
            }
            file.save();
            return fs
                .readFileSync(path.resolve(dir, `out${extension}`), "utf-8")
                .split("\n")
                .filter(line => line.startsWith("import"));
        }

        it("writes import type when every name is a type", () => {
            expect(importsOf("type A", "type B as C")).deep.equals([`import type { A, B as C } from "./a.js";`]);
        });

        it("marks type names inline when the import also has values", () => {
            expect(importsOf("type A", "b")).deep.equals([`import { type A, b } from "./a.js";`]);
        });

        it("replaces a type import with a later value import of the same name", () => {
            expect(importsOf("type A", "A")).deep.equals([`import { A } from "./a.js";`]);
        });

        it("keeps a value import when the same name is added as a type", () => {
            expect(importsOf("A", "type A")).deep.equals([`import { A } from "./a.js";`]);
        });

        it("replaces an aliased type import with the same aliased value import", () => {
            expect(importsOf("type A as B", "A as B")).deep.equals([`import { A as B } from "./a.js";`]);
        });

        it("writes declaration files with plain names under import type", () => {
            expect(importsIn(".d.ts", ["type A", "b"])).deep.equals([`import type { A, b } from "./a.js";`]);
        });
    });
}
