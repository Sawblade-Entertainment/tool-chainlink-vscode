// The slice of the VS Code API the completion provider uses, for running it under node --test.
const path = require("path");
class Position { constructor(line, character) { this.line = line; this.character = character; } }
class Range { constructor(a, b, c, d) { this.start = new Position(a, b); this.end = new Position(c, d); } }
class SnippetString { constructor(value) { this.value = value; } }
class MarkdownString { constructor(value = "") { this.value = value; } appendMarkdown(s) { this.value += s; return this; } }
class CompletionItem { constructor(label, kind) { this.label = label; this.kind = kind; } }
class CompletionList { constructor(items, isIncomplete) { this.items = items; this.isIncomplete = isIncomplete; } }
const Uri = { file: (p) => ({ scheme: "file", fsPath: p, toString: () => "file://" + p }) };
const CompletionItemKind = new Proxy({}, { get: (_, k) => k });
module.exports = {
  Position, Range, SnippetString, MarkdownString, CompletionItem, CompletionList, Uri, CompletionItemKind,
  languages: { registerCompletionItemProvider: () => ({ dispose() {} }) },
  window: { createOutputChannel: () => ({ append() {}, appendLine() {}, show() {}, dispose() {} }) },
  /** A TextDocument over a string. */
  makeDocument(file, text) {
    const lines = text.split("\n");
    return {
      uri: Uri.file(file),
      getText: () => text,
      lineAt: (i) => ({ text: lines[i] }),
      path,
    };
  },
};
