"use strict";

const { spawn } = require("child_process");
const { fileURLToPath } = require("url");
const path = require("path");

const ERROR = 1;
const WARNING = 2;
const UNNECESSARY = 1;
const FULL_TEXT_SYNC = 1;
const DEBOUNCE_MS = 200;

const documents = new Map();
const timers = new Map();
const processes = new Map();

let input = Buffer.alloc(0);
let workspaceRoot = process.env.SELENE_WORKTREE || process.cwd();
let shuttingDown = false;
let startErrorShown = false;
let configErrorShown = false;

function send(message) {
    const body = JSON.stringify(message);
    process.stdout.write(
        `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`,
    );
}

function respond(id, result) {
    send({ jsonrpc: "2.0", id, result });
}

function respondError(id, message) {
    send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message },
    });
}

function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
}

function readMessages() {
    while (true) {
        const crlf = input.indexOf("\r\n\r\n");
        const lf = input.indexOf("\n\n");

        let separator;
        let separatorLength;

        if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
            separator = crlf;
            separatorLength = 4;
        } else if (lf >= 0) {
            separator = lf;
            separatorLength = 2;
        } else {
            return;
        }

        const header = input.subarray(0, separator).toString("ascii");
        const match = /^Content-Length:\s*(\d+)$/im.exec(header);

        if (!match) {
            console.error("Received an LSP message without Content-Length");
            input = Buffer.alloc(0);
            return;
        }

        const start = separator + separatorLength;
        const end = start + Number(match[1]);

        if (input.length < end) return;

        const body = input.subarray(start, end).toString("utf8");
        input = input.subarray(end);

        try {
            handle(JSON.parse(body));
        } catch (error) {
            console.error(error.stack || error);
        }
    }
}

function handle(message) {
    const request = Object.prototype.hasOwnProperty.call(message, "id");

    switch (message.method) {
        case "initialize":
            initialize(message);
            return;
        case "initialized":
        case "$/cancelRequest":
            return;
        case "shutdown":
            shuttingDown = true;
            cancelAll();
            if (request) respond(message.id, null);
            return;
        case "exit":
            process.exit(shuttingDown ? 0 : 1);
            return;
        case "textDocument/didOpen":
            openDocument(message.params);
            return;
        case "textDocument/didChange":
            changeDocument(message.params);
            return;
        case "textDocument/didSave":
            schedule(message.params?.textDocument?.uri, 0);
            return;
        case "textDocument/didClose":
            closeDocument(message.params);
            return;
        default:
            if (request) respondError(message.id, "Method not found");
    }
}

function initialize(message) {
    const params = message.params || {};
    const rootUri = params.rootUri || params.workspaceFolders?.[0]?.uri;

    if (rootUri) {
        workspaceRoot = uriToPath(rootUri);
    }

    respond(message.id, {
        capabilities: {
            positionEncoding: "utf-16",
            textDocumentSync: {
                openClose: true,
                change: FULL_TEXT_SYNC,
                save: true,
            },
        },
        serverInfo: {
            name: "zed-selene",
            version: "1.0.0",
        },
    });
}

function openDocument(params = {}) {
    const document = params.textDocument;
    if (!document?.uri) return;

    documents.set(document.uri, {
        languageId: String(document.languageId || "").toLowerCase(),
        text: document.text || "",
        version: document.version,
        run: 0,
    });

    schedule(document.uri, 0);
}

function changeDocument(params = {}) {
    const uri = params.textDocument?.uri;
    const document = uri && documents.get(uri);
    const change = params.contentChanges?.at(-1);

    if (!document || typeof change?.text !== "string") return;

    document.text = change.text;
    document.version = params.textDocument.version;
    schedule(uri, DEBOUNCE_MS);
}

function closeDocument(params = {}) {
    const uri = params.textDocument?.uri;
    if (!uri) return;

    clearTimeout(timers.get(uri));
    timers.delete(uri);
    cancel(uri);
    documents.delete(uri);
    publish(uri, [], undefined);
}

function schedule(uri, delay) {
    const document = uri && documents.get(uri);
    if (!document) return;

    if (document.languageId !== "lua" && document.languageId !== "luau") {
        publish(uri, [], document.version);
        return;
    }

    clearTimeout(timers.get(uri));
    cancel(uri);

    timers.set(
        uri,
        setTimeout(() => {
            timers.delete(uri);
            lint(uri);
        }, Math.max(0, delay)),
    );
}

function lint(uri) {
    const document = documents.get(uri);
    if (!document) return;

    const run = ++document.run;
    const child = spawn(
        process.env.SELENE_BIN || "selene",
        ["--display-style=json2", "--no-summary", "-"],
        {
            cwd: workspaceRoot || path.dirname(uriToPath(uri)),
            windowsHide: true,
        },
    );

    processes.set(uri, child);

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
        stderr += chunk;
    });
    child.stdin.on("error", () => {});

    child.on("error", (error) => {
        clearProcess(uri, child);

        if (!child.cancelled) {
            publish(uri, [], document.version);

            if (!startErrorShown) {
                startErrorShown = true;
                notify("window/showMessage", {
                    type: ERROR,
                    message: `Selene could not start: ${error.message}`,
                });
            }
        }
    });

    child.on("close", (code) => {
        clearProcess(uri, child);
        if (child.cancelled) return;

        const current = documents.get(uri);
        if (!current || current.run !== run) return;

        if (stdout.trim()) {
            startErrorShown = false;
            publish(
                uri,
                parseDiagnostics(stdout, current.text, uri),
                current.version,
            );
            return;
        }

        publish(uri, [], current.version);

        if (code !== 0 && stderr.trim() && !startErrorShown) {
            startErrorShown = true;
            notify("window/showMessage", {
                type: ERROR,
                message: `Selene failed: ${stderr.trim()}`,
            });
        }
    });

    child.stdin.end(document.text);
}

function parseDiagnostics(output, text, uri) {
    const diagnostics = [];
    let invalidConfig;

    for (const line of output.split(/\r?\n/)) {
        if (!line.trim()) continue;

        let item;
        try {
            item = JSON.parse(line);
        } catch {
            continue;
        }

        if (item.type === "InvalidConfig") {
            invalidConfig = item.error || "Invalid Selene configuration";
            continue;
        }

        if (item.type !== "Diagnostic") continue;

        const primary = item.primary_label || {};
        let message = item.message || "Selene diagnostic";

        if (primary.message) {
            message += `\n${primary.message}`;
        }

        if (Array.isArray(item.notes) && item.notes.length) {
            message += `\n${item.notes
                .map((note) => `note: ${note}`)
                .join("\n")}`;
        }

        const diagnostic = {
            range: spanToRange(primary.span, text),
            message,
            severity:
                String(item.severity).toLowerCase() === "error"
                    ? ERROR
                    : WARNING,
            source: "selene",
        };

        if (item.code) {
            diagnostic.code = item.code;
        }

        if (item.code === "unused_variable") {
            diagnostic.tags = [UNNECESSARY];
        }

        if (Array.isArray(item.secondary_labels) && item.secondary_labels.length) {
            diagnostic.relatedInformation = item.secondary_labels.map((label) => ({
                location: {
                    uri,
                    range: spanToRange(label.span, text),
                },
                message: label.message || "Related location",
            }));
        }

        diagnostics.push(diagnostic);
    }

    if (invalidConfig && !configErrorShown) {
        configErrorShown = true;
        notify("window/showMessage", {
            type: ERROR,
            message: `Selene configuration is invalid: ${invalidConfig}`,
        });
    } else if (!invalidConfig) {
        configErrorShown = false;
    }

    return diagnostics;
}

function spanToRange(span = {}, text) {
    const start = byteOffsetToPosition(text, Number(span.start) || 0);
    let end = byteOffsetToPosition(
        text,
        Number(span.end) || Number(span.start) || 0,
    );

    if (start.line === end.line && start.character === end.character) {
        end = advancePosition(text, end);
    }

    return { start, end };
}

function byteOffsetToPosition(text, targetByteOffset) {
    const target = Math.max(0, targetByteOffset);
    let bytes = 0;
    let line = 0;
    let character = 0;

    for (let index = 0; index < text.length && bytes < target;) {
        const codePoint = text.codePointAt(index);
        const width = codePoint > 0xffff ? 2 : 1;
        const value = String.fromCodePoint(codePoint);
        const byteLength = Buffer.byteLength(value, "utf8");

        if (bytes + byteLength > target) break;

        bytes += byteLength;
        index += width;

        if (value === "\n") {
            line += 1;
            character = 0;
        } else if (value !== "\r") {
            character += width;
        }
    }

    return { line, character };
}

function advancePosition(text, position) {
    const offset = positionToOffset(text, position);
    if (offset >= text.length) return position;

    const codePoint = text.codePointAt(offset);
    return offsetToPosition(
        text,
        offset + (codePoint > 0xffff ? 2 : 1),
    );
}

function positionToOffset(text, target) {
    let line = 0;
    let character = 0;

    for (let index = 0; index < text.length;) {
        if (line === target.line && character >= target.character) {
            return index;
        }

        const codePoint = text.codePointAt(index);
        const width = codePoint > 0xffff ? 2 : 1;
        const value = String.fromCodePoint(codePoint);
        index += width;

        if (value === "\n") {
            if (line === target.line) return index - width;
            line += 1;
            character = 0;
        } else if (value !== "\r") {
            character += width;
        }
    }

    return text.length;
}

function offsetToPosition(text, targetOffset) {
    let line = 0;
    let character = 0;

    for (let index = 0; index < text.length && index < targetOffset;) {
        const codePoint = text.codePointAt(index);
        const width = codePoint > 0xffff ? 2 : 1;
        const value = String.fromCodePoint(codePoint);
        index += width;

        if (value === "\n") {
            line += 1;
            character = 0;
        } else if (value !== "\r") {
            character += width;
        }
    }

    return { line, character };
}

function publish(uri, diagnostics, version) {
    notify("textDocument/publishDiagnostics", {
        uri,
        diagnostics,
        version,
    });
}

function clearProcess(uri, child) {
    if (processes.get(uri) === child) {
        processes.delete(uri);
    }
}

function cancel(uri) {
    const child = processes.get(uri);
    if (!child) return;

    child.cancelled = true;
    processes.delete(uri);

    try {
        child.kill();
    } catch {
        // The process has already exited.
    }
}

function cancelAll() {
    for (const uri of processes.keys()) {
        cancel(uri);
    }
}

function uriToPath(uri) {
    try {
        return fileURLToPath(uri);
    } catch {
        return uri;
    }
}

function start() {
    process.stdin.on("data", (chunk) => {
        input = Buffer.concat([input, chunk]);
        readMessages();
    });
}

if (require.main === module) {
    start();
}

module.exports = {
    byteOffsetToPosition,
    parseDiagnostics,
    positionToOffset,
    spanToRange,
    start,
};
