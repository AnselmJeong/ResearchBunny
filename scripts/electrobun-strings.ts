import type { BunPlugin } from "bun";
// Electrobun 1.18.1 was written for Bun 1.3, where a callback's `cstring` argument arrives as an
// address. Bun 1.4 hands over the string itself, so `new CString(argument)` throws and no window
// event, UI request or menu click reaches the app. Bun 1.4 is needed all the same: before 1.4.0 a
// threadsafe callback could corrupt the garbage collector's handles, and the app then hung or
// crashed and could not be quit (oven-sh/bun PR 31332). Drop this with Electrobun 2.
const CALL = /\bnew CString\(/g;
export const CALLBACK_STRINGS = 12;
const HELPER = `
function callbackString(value: unknown): string {
	return typeof value === "number" || typeof value === "bigint"
		? new CString(value as unknown as Pointer).toString()
		: String(value ?? "");
}
`;
/** Electrobun's native.ts with every string argument read in the form either Bun gives it. */
export function readCallbackStrings(source: string): string {
  const found = source.match(CALL)?.length ?? 0;
  if (found !== CALLBACK_STRINGS)
    throw new Error(
      `Electrobun's native.ts reads ${found} strings, not ${CALLBACK_STRINGS}: check scripts/electrobun-strings.ts against this version.`,
    );
  return source.replace(CALL, "callbackString(") + HELPER;
}
export const electrobunStrings: BunPlugin = {
  name: "electrobun-strings",
  setup(build) {
    let applied = false;
    build.onLoad(
      { filter: /[\\/]electrobun[\\/].*[\\/]bun[\\/]proc[\\/]native\.ts$/ },
      async ({ path }) => {
        applied = true;
        return {
          contents: readCallbackStrings(await Bun.file(path).text()),
          loader: "ts",
        };
      },
    );
    build.onEnd(() => {
      if (!applied)
        throw new Error("Electrobun's native.ts was not found in the bundle.");
    });
  },
};
