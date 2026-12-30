// @ts-check
// Appends root-anchored ignore lines to the repository's `.gitignore`, never rewriting
// another line. Used by `/qa-access` (`access apply`, for the line `access check` offers) and by
// `/qa-init` (`init apply`). (`/qa-access` is the skill that sets up login notes in `.qa/access.md`.)
//
//   appendIgnoreLines(top, lines)
//                                appends each of `lines` to `<top>/.gitignore`, in one write, unless
//                                a line equal to it is there: `{added}`. Creates the file when it is
//                                missing, and ends the file's last line first when it has no
//                                trailing newline.
//   withIgnoreLines(text, lines) what that append makes of a `.gitignore` that holds `text`
//   ignoreLineProblem(line)      why `line` is not one root-anchored ignore line, or null
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const GITIGNORE = ".gitignore";

// A line `access check` offers is one path anchored at the repository root (`/.qa/auth`,
// `/.qa/.auth/`): a single line, starting `/`, with no surrounding whitespace.
/**
 * @param {string} line
 * @returns {string | null}
 */
export function ignoreLineProblem(line) {
  if (line === "" || /[\r\n]/.test(line)) return "the ignore line is one non-empty line";
  if (line !== line.trim()) return "the ignore line has no leading or trailing whitespace";
  if (!line.startsWith("/") || line === "/") return "the ignore line is a path from the repository root, starting `/`, as `access check` prints it";
  return null;
}

/**
 * `text` with each of `lines` it doesn't hold yet added at its end.
 * @param {string} text
 * @param {readonly string[]} lines
 * @returns {string}
 */
export function withIgnoreLines(text, lines) {
  // Git strips a line's trailing spaces and a CRLF's carriage return: such a line is already there.
  const present = new Set(text.split("\n").map((l) => l.replace(/\r$/, "").trimEnd()));
  const missing = [...new Set(lines)].filter((line) => !present.has(line));
  if (missing.length === 0) return text;
  return `${text}${text !== "" && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`;
}

/**
 * @param {string} top The repository's top directory.
 * @param {readonly string[]} lines
 * @returns {{ added: boolean }}
 */
export function appendIgnoreLines(top, lines) {
  const path = join(top, GITIGNORE);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const added = withIgnoreLines(text, lines).slice(text.length);
  if (added === "") return { added: false };
  appendFileSync(path, added);
  return { added: true };
}
