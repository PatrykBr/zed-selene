# Selene for Zed

A clean Zed extension providing live Selene diagnostics for Lua and Luau.

## Why there is a bridge

Selene is a command-line linter and does not include an LSP server. The small
embedded JavaScript bridge is therefore required to:

- receive document changes from Zed;
- run Selene against the in-memory document;
- convert Selene's JSON byte offsets to LSP UTF-16 positions;
- publish diagnostics back to Zed.

It is bundled directly with the extension. Users do not install, patch, or
download a separate `selene-lsp` support bundle.

## Behaviour

- Uses `selene` from the active workspace PATH when it is installed.
- Otherwise downloads the official Selene release for the active platform.
- Lints on open, after edits, and on save.
- Cancels outdated lint runs when newer edits arrive.
- Uses the project root as the working directory so `selene.toml` is found.
- Contains no machine-specific paths or project-specific patches.

The PATH lookup happens in the environment where the project is open, so it
works with local projects and WSL worktrees.

## Development installation

1. Extract the archive.
2. Remove any older Selene dev extension from Zed.
3. Run **Extensions: Install Dev Extension**.
4. Select this folder.
5. Reopen a Lua or Luau file.

## Zed settings

```json
{
  "languages": {
    "Lua": {
      "language_servers": ["lua-language-server", "selene", "stylua", "..."]
    },
    "Luau": {
      "language_servers": ["luau-lsp", "selene", "stylua", "..."]
    }
  }
}
```

No `lsp.selene` settings or custom executable paths are required.
