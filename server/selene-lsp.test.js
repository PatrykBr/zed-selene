"use strict";

const assert = require("assert");
const {
    byteOffsetToPosition,
    parseDiagnostics,
    positionToOffset,
    spanToRange,
} = require("./selene-lsp");

assert.deepStrictEqual(byteOffsetToPosition("abc\nxyz", 5), {
    line: 1,
    character: 1,
});

assert.deepStrictEqual(
    byteOffsetToPosition("a😀b", Buffer.byteLength("a😀", "utf8")),
    { line: 0, character: 3 },
);

assert.strictEqual(
    positionToOffset("abc\r\nxyz", { line: 1, character: 2 }),
    "abc\r\nxy".length,
);

assert.deepStrictEqual(spanToRange({ start: 6, end: 9 }, "local foo = 1"), {
    start: { line: 0, character: 6 },
    end: { line: 0, character: 9 },
});

const output = `${JSON.stringify({
    type: "Diagnostic",
    severity: "Warning",
    code: "unused_variable",
    message: "unused variable `foo`",
    primary_label: {
        span: { start: 6, end: 9 },
        message: "`foo` is never used",
    },
    notes: ["prefix it with an underscore"],
    secondary_labels: [],
})}\n`;

const diagnostics = parseDiagnostics(
    output,
    "local foo = 1\n",
    "file:///tmp/init.luau",
);

assert.strictEqual(diagnostics.length, 1);
assert.strictEqual(diagnostics[0].severity, 2);
assert.strictEqual(diagnostics[0].source, "selene");
assert.strictEqual(diagnostics[0].code, "unused_variable");
assert.deepStrictEqual(diagnostics[0].tags, [1]);

console.log("Selene bridge tests passed");
