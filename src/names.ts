// Single source of truth for the slash command name.
//
// The TUI part and the GUI part must never declare their own literals: if both
// parts were ever active in one host, two handlers claiming /git would fight
// over the same command. The idempotency/collision test asserts both files
// import from here and that the alias set never contains the name itself.
export const GIT_SLASH_NAME = "git"
export const GIT_SLASH_ALIASES = ["git-control"] as const