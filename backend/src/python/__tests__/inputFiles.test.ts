/**
 * Input files of a run: the files a script is given to read (attached data
 * files, the PDF a conversion works on).
 *
 * The checks made before a run are tested as plain functions. What the
 * script then finds is tested for real, with the real interpreter, as a
 * subprocess of the tests: the bytes it reads, where they are, that they are
 * read-only, that they do not come back as files the script produced, and
 * that the next run does not find them.
 */
import "../../documents/__tests__/testEnv";

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, test } from "node:test";

import { ToolError } from "../../util/errors";
import { checkInputFiles, isSafeInputFileName, runPython } from "../runner";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Runs a script that prints one JSON object, and returns that object. */
async function jsonOf(
  code: string,
  inputFiles?: { name: string; data: Buffer }[],
): Promise<{ value: Record<string, unknown>; artifacts: string[] }> {
  const r = await runPython({ code, timeoutMs: 30_000, inputFiles });
  assert.equal(r.exitCode, 0, r.stderr);
  return {
    value: JSON.parse(r.stdout) as Record<string, unknown>,
    artifacts: r.artifacts.map((a) => a.name),
  };
}

describe("names of input files", () => {
  test("plain file names are accepted", () => {
    for (const name of ["data.csv", "table_2.final.npy", "A-b_c.JSON", "7.dat", "_x", "a".repeat(200)]) {
      assert.equal(isSafeInputFileName(name), true, name);
    }
  });

  test("anything that could leave the directory, hide, or pass for an option is refused", () => {
    for (const name of [
      "",
      "../data.csv",
      "dir/data.csv",
      "dir\\data.csv",
      "/etc/passwd",
      "..",
      ".",
      ".hidden",
      "-rf",
      "data file.csv",
      "données.csv",
      "data.csv\n",
      "data\0.csv",
      "a".repeat(201),
    ]) {
      assert.equal(isSafeInputFileName(name), false, JSON.stringify(name));
    }
  });
});

describe("checking the input files of a run", () => {
  const refused = (files: { name: string }[], message: RegExp) =>
    assert.throws(
      () => checkInputFiles(files),
      (err: unknown) => {
        assert.ok(err instanceof ToolError);
        assert.equal(err.code, "invalid_input_files");
        assert.match(err.message, message);
        return true;
      },
    );

  test("no file, and any number of files, are accepted", () => {
    checkInputFiles([]);
    checkInputFiles([{ name: "a.csv" }, { name: "b.csv" }]);
    checkInputFiles(Array.from({ length: 200 }, (_, i) => ({ name: `f${i}.dat` })));
  });

  test("an unsafe name is refused", () => {
    refused([{ name: "../a.csv" }], /cannot be the name of an input file/);
  });

  test("two files of the same name are refused", () => {
    refused([{ name: "a.csv" }, { name: "a.csv" }], /Two input files are named "a\.csv"/);
  });

  test("a run with unacceptable files is not started", async () => {
    await assert.rejects(
      runPython({
        code: 'print("started")',
        timeoutMs: 30_000,
        inputFiles: [{ name: "../escape.txt", data: Buffer.from("x") }],
      }),
      (err: unknown) => err instanceof ToolError && err.code === "invalid_input_files",
    );
  });
});

describe("what a script finds", () => {
  // Bytes that are not text, including NUL and bytes above 0x7f.
  const binary = Buffer.concat([Buffer.from([0, 255, 10, 13, 0]), randomBytes(4096)]);
  const csv = Buffer.from("x,y\n1,2\n3,4\n", "utf-8");

  test("the files, byte for byte, in the directory named by SOLVER_INPUTS_DIR", async () => {
    const { value, artifacts } = await jsonOf(
      `
import hashlib, json, os
d = os.environ["SOLVER_INPUTS_DIR"]
names = sorted(os.listdir(d))
print(json.dumps({
    "names": names,
    "hashes": {n: hashlib.sha256(open(os.path.join(d, n), "rb").read()).hexdigest() for n in names},
    "csv": open(os.path.join(d, "table.csv"), encoding="utf-8").read(),
    "insideCwd": os.path.realpath(d).startswith(os.path.realpath(os.getcwd()) + os.sep),
}))
`,
      [
        { name: "table.csv", data: csv },
        { name: "array.npy", data: binary },
      ],
    );
    assert.deepEqual(value.names, ["array.npy", "table.csv"]);
    assert.deepEqual(value.hashes, { "array.npy": sha256(binary), "table.csv": sha256(csv) });
    assert.equal(value.csv, "x,y\n1,2\n3,4\n");
    // Not where the script's own files are collected from.
    assert.equal(value.insideCwd, false);
    assert.deepEqual(artifacts, []);
  });

  test("a file larger than one piece of the request, byte for byte", async () => {
    // Sent in several pieces (see BASE64_PIECE_BYTES in runner.ts), none of
    // which ends on the boundary of the file.
    const large = randomBytes(7 * 1024 * 1024 + 1);
    const { value } = await jsonOf(
      `
import hashlib, json, os
d = os.environ["SOLVER_INPUTS_DIR"]
def digest(n):
    return hashlib.sha256(open(os.path.join(d, n), "rb").read()).hexdigest()
print(json.dumps({"large": digest("large.bin"), "small": digest("table.csv")}))
`,
      [
        { name: "large.bin", data: large },
        { name: "table.csv", data: csv },
      ],
    );
    assert.deepEqual(value, { large: sha256(large), small: sha256(csv) });
  });

  test("the files are read-only, and writing next to them is refused", async () => {
    const { value } = await jsonOf(
      `
import json, os, stat
d = os.environ["SOLVER_INPUTS_DIR"]
p = os.path.join(d, "table.csv")
def attempt(action):
    try:
        action()
        return "done"
    except OSError as e:
        return type(e).__name__
print(json.dumps({
    "fileMode": oct(stat.S_IMODE(os.stat(p).st_mode)),
    "dirMode": oct(stat.S_IMODE(os.stat(d).st_mode)),
    "overwrite": attempt(lambda: open(p, "w").write("changed")),
    "append": attempt(lambda: open(p, "a").write("more")),
    "create": attempt(lambda: open(os.path.join(d, "new.txt"), "w").write("x")),
    "remove": attempt(lambda: os.remove(p)),
    "after": open(p, encoding="utf-8").read(),
}))
`,
      [{ name: "table.csv", data: csv }],
    );
    assert.equal(value.fileMode, "0o444");
    assert.equal(value.dirMode, "0o555");
    // Root ignores file modes; the tests are not expected to run as root.
    if (process.getuid?.() !== 0) {
      assert.equal(value.overwrite, "PermissionError");
      assert.equal(value.append, "PermissionError");
      assert.equal(value.create, "PermissionError");
      assert.equal(value.remove, "PermissionError");
    }
    assert.equal(value.after, "x,y\n1,2\n3,4\n");
  });

  test("input files do not come back with the files the script produced", async () => {
    const { artifacts } = await jsonOf(
      `
import json, os
src = os.path.join(os.environ["SOLVER_INPUTS_DIR"], "table.csv")
open("summary.txt", "w").write(str(len(open(src).read())))
print(json.dumps({}))
`,
      [{ name: "table.csv", data: csv }],
    );
    assert.deepEqual(artifacts, ["summary.txt"]);
  });

  test("a run without input files finds an empty directory, not the files of the run before", async () => {
    const first = await jsonOf(
      'import json, os\nprint(json.dumps({"dir": os.environ["SOLVER_INPUTS_DIR"]}))',
      [{ name: "secret.csv", data: csv }],
    );
    const second = await jsonOf(
      `
import json, os
d = os.environ["SOLVER_INPUTS_DIR"]
print(json.dumps({
    "dir": d,
    "names": os.listdir(d),
    "earlierStillThere": os.path.exists(${JSON.stringify(first.value.dir)}),
}))
`,
    );
    assert.notEqual(second.value.dir, first.value.dir);
    assert.deepEqual(second.value.names, []);
    assert.equal(second.value.earlierStillThere, false);
  });

  test("the files are not passed on the command line or in the environment", async () => {
    const marker = "MARKER_3f9c1b7e";
    const { value } = await jsonOf(
      `
import json, os, sys
print(json.dumps({
    "inArgv": any(${JSON.stringify(marker)} in a for a in sys.argv),
    "inEnv": any(${JSON.stringify(marker)} in v for v in os.environ.values()),
    "stdin": sys.stdin.read(),
}))
`,
      [{ name: "note.txt", data: Buffer.from(`content ${marker}`) }],
    );
    assert.equal(value.inArgv, false);
    assert.equal(value.inEnv, false);
    // The request was read whole before the script started: nothing is left for it.
    assert.equal(value.stdin, "");
  });
});
