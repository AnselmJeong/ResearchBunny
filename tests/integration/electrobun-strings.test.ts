import { test } from "bun:test";
import assert from "node:assert/strict";
import { CFunction, CString, JSCallback, ptr } from "bun:ffi";
import {
  CALLBACK_STRINGS,
  readCallbackStrings,
} from "../../scripts/electrobun-strings";
import config from "../../electrobun.config";

const NATIVE = "node_modules/electrobun/dist/api/bun/proc/native.ts";

test("every string Electrobun's callbacks receive is read in the form Bun gives it", async () => {
  const source = await Bun.file(NATIVE).text();
  const read = readCallbackStrings(source);
  // The helper's own call is the only one left.
  assert.equal(read.match(/new CString\(/g)?.length, 1);
  assert.equal(read.match(/callbackString\(/g)?.length, CALLBACK_STRINGS + 1);
  // Another Electrobun must be looked at, not patched by guesswork.
  assert.throws(() => readCallbackStrings("new CString(a)"), /reads 1 strings/);
});

test("the helper reads an address, a string and nothing at all", () => {
  const source = readCallbackStrings(
    "new CString(a);".repeat(CALLBACK_STRINGS),
  );
  const helper = new Bun.Transpiler({ loader: "ts" }).transformSync(
    source.slice(source.indexOf("function callbackString")),
  );
  const read = new Function("CString", `${helper};return callbackString`)(
    CString,
  ) as (value: unknown) => string;
  const bytes = Buffer.from('{"제목":"뇌"}\0');
  assert.equal(read(ptr(bytes)), '{"제목":"뇌"}');
  assert.equal(read('{"제목":"뇌"}'), '{"제목":"뇌"}');
  assert.equal(read(null), "");
  // What this Bun really passes to a callback.
  let got = "";
  const callback = new JSCallback(
    (value: unknown) => void (got = read(value)),
    {
      args: ["cstring"],
      returns: "void",
    },
  );
  CFunction({ ptr: callback.ptr!, args: ["ptr"], returns: "void" })(ptr(bytes));
  callback.close();
  assert.equal(got, '{"제목":"뇌"}');
});

test("the app ships a Bun whose threadsafe callbacks do not corrupt the collector", () => {
  assert(Bun.semver.satisfies(config.build.bunVersion, ">=1.4.0"));
  assert(config.build.bun.plugins.some((p) => p.name === "electrobun-strings"));
});
