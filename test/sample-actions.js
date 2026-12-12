import { readFileSync } from "node:fs";

/**
 * Read only the documented actions.sample.yml subset, not general YAML.
 * Argv arrays must be JSON; unknown syntax, indentation and fields fail closed.
 * The optional file argument is useful for testing malformed sample fixtures.
 */
export function readSampleActions(file = new URL("../actions.sample.yml", import.meta.url)) {
  const actions = [];
  const headers = ["- id: statusline", "  config:", "    actions:"];
  let header = 0;
  let current;
  let inSteps = false;
  const fail = (line, reason) => {
    throw new Error(`Unsupported sample syntax at line ${line}: ${reason}`);
  };
  const finish = (line) => {
    if (!current) return;
    if (!current.label || !Object.hasOwn(current, "timeoutMs") ||
        (Object.hasOwn(current, "command") === Object.hasOwn(current, "steps")) ||
        current.steps?.length === 0) fail(line, "action needs label, timeoutMs and exactly one nonempty command/steps");
    if (actions.some(({ id }) => id === current.id)) fail(line, "duplicate action id");
    actions.push(current);
  };
  const argv = (text, line) => {
    let value;
    try { value = JSON.parse(text); }
    catch { fail(line, "argv must use JSON double-quoted array syntax"); }
    if (!Array.isArray(value) || value.length === 0 ||
        !value.every((part) => typeof part === "string" && part.length > 0)) {
      fail(line, "argv must be a nonempty array of nonempty strings");
    }
    return value;
  };
  const lines = readFileSync(file, "utf8").split(/\r?\n/u);
  for (const [index, text] of lines.entries()) {
    const line = index + 1;
    if (/^\s*(?:#.*)?$/u.test(text)) continue;
    if (header < headers.length) {
      if (text !== headers[header]) fail(line, `expected ${JSON.stringify(headers[header])}`);
      header += 1;
      continue;
    }
    let match = /^ {6}- id: ([a-z][a-z0-9_-]*)$/u.exec(text);
    if (match) {
      finish(line);
      current = { id: match[1] };
      inSteps = false;
      continue;
    }
    if (!current) fail(line, "expected an action with six-space indentation");
    match = /^ {10}- (\[.*\])$/u.exec(text);
    if (match) {
      if (!inSteps) fail(line, "step outside steps list");
      current.steps.push(argv(match[1], line));
      continue;
    }
    match = /^ {8}(label|command|steps|timeoutMs):(.*)$/u.exec(text);
    if (!match) fail(line, "unknown field or indentation");
    const [, key, value] = match;
    if (Object.hasOwn(current, key)) fail(line, `duplicate ${key}`);
    inSteps = key === "steps";
    if (key === "steps") {
      if (value !== "") fail(line, "steps must be an indented list");
      current.steps = [];
    } else if (key === "command") {
      if (!value.startsWith(" [")) fail(line, "command must be a JSON argv array");
      current.command = argv(value.slice(1), line);
    } else if (key === "label") {
      if (!/^ [a-zA-Z0-9][a-zA-Z0-9 _-]*$/u.test(value)) fail(line, "label must be a plain supported scalar");
      current.label = value.slice(1);
    } else {
      if (!/^ [1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) fail(line, "timeoutMs must be a positive integer");
      current.timeoutMs = Number(value);
    }
  }
  if (header !== headers.length) fail(lines.length, "incomplete sample header");
  finish(lines.length);
  if (actions.length === 0) fail(lines.length, "empty actions list");
  return actions;
}
