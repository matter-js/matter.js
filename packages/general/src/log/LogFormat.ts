/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { serialize } from "#util/serialize.js";
import { ImplementationError, InternalError, MatterError } from "../MatterError.js";
import { Bytes } from "../util/Bytes.js";
import { Lifecycle } from "../util/Lifecycle.js";
import { isObject } from "../util/Type.js";
import { Diagnostic } from "./Diagnostic.js";
import { LogLevel } from "./LogLevel.js";

const INDENT_SPACES = 2;

/**
 * Get a diagnostic formatter for the specified format.
 *
 * A "diagnostic formatter" converts arbitrary values into a formatted string.  Formatting is controlled by type and the
 * {@link Diagnostic.presentation} and {@link Diagnostic.value} properties.
 */
export function LogFormat(format: string | LogFormat.Formatter): LogFormat.Formatter {
    if (typeof format === "function") {
        return format;
    }

    const fn = LogFormat.formats[format];
    if (fn === undefined) {
        throw new ImplementationError(`Unsupported log format "${format}"`);
    }

    return fn;
}

/**
 * Log stylization support.
 */
export namespace LogFormat {
    /**
     * A function that formats a log message.
     */
    export type Formatter = (diagnostic: unknown, indents?: number) => string;

    /**
     * Supported formats.  You may add to this object to register new named formats.
     */
    export const formats: Record<string, Formatter> = {};

    /**
     * Built in formatter that produces plaintext.
     */
    export const PLAIN = "plain";

    /**
     * Built in formatter that produces text styled using ANSI escapes.
     **/
    export const ANSI = "ansi";

    /**
     * Built in formatter that produces HTML.
     */
    export const HTML = "html";

    /**
     * Built in formatter that writes each log message as one line of JSON, for log collectors.
     *
     * A record has these keys:
     *
     *   - `time`: the time in ISO 8601 UTC
     *   - `level`: the log level name
     *   - `facility`: the facility
     *   - `origin`: the origin name, only when the text formats show the origin
     *   - `message`: the message values as the {@link PLAIN} format renders them
     *   - `attributes`: the structured values of the message, left out when there are none
     *
     * The nesting prefix of `Logger.nest` is not written.
     *
     * `attributes` holds the entries of the dictionaries ({@link Diagnostic.dict}) and the flags
     * ({@link Diagnostic.asFlags}) in the message, including flags that are an entry of such a dictionary.
     * Dictionaries and flags inside a {@link Diagnostic.list} or nested in the value of a keyed entry do not count.  If
     * an entry value is a function, its result is the entry value.  The attribute value of an entry is:
     *
     *   - a boolean, string, finite number or null: the value itself
     *   - undefined: null
     *   - a date: the date in ISO 8601 UTC
     *   - any other value: the text the {@link PLAIN} format renders for it; multi-line text keeps the indentation of
     *     the PLAIN layout
     *
     * Each set flag becomes an attribute with the value `true`.  A flag that is not set is absent.  A flag entry whose
     * value is produced by a function keeps its key in the text formats, so it becomes a text attribute too.
     *
     * One key can have a different type in each message.  A key that occurs more than once with different values in
     * one message is left out of `attributes`.  `message` still shows each value.
     *
     * A value without the message presentation of {@link Diagnostic.message} is formatted as {@link PLAIN} text, also
     * when it proxies to a message through {@link Diagnostic.value}.
     */
    export const JSON_LINES = "json";

    /**
     * Format a value to string using the specified format.
     */
    export function format(value: unknown, format: string | Formatter = PLAIN): string {
        return LogFormat(format)(value);
    }
}

export type DiagnosticProducer = () => string;

interface Formatter {
    message(message: Diagnostic.Message): string;
    text(text: string): string;
    indent(producer: DiagnosticProducer): string;
    break(): string;

    /**
     * Render one dictionary entry.
     *
     * The key is undefined for a flag entry, which renders without its key.  If the entry value is a function, the
     * value is the result of that function.  {@link render} renders the value and must be called exactly once.
     */
    entry(key: string | undefined, value: unknown, render: DiagnosticProducer): string;

    /**
     * Render the names of a flag value ({@link Diagnostic.flag}).  {@link names} is not empty.
     */
    keylike(names: readonly string[]): string;
    strong(producer: DiagnosticProducer): string;
    weak(producer: DiagnosticProducer): string;
    error(producer: DiagnosticProducer): string;
    status(status: Lifecycle.Status, producer: DiagnosticProducer): string;
    via(text: string): string;
    added(producer: DiagnosticProducer): string;
    deleted(producer: DiagnosticProducer): string;
}

const LifecycleIcons = {
    [Lifecycle.Status.Unknown]: "?",
    [Lifecycle.Status.Inactive]: "💤",
    [Lifecycle.Status.Initializing]: "⌛",
    [Lifecycle.Status.Active]: "✓",
    [Lifecycle.Status.Crashed]: "✗",
    [Lifecycle.Status.Destroying]: "☠︎",
    [Lifecycle.Status.Destroyed]: "☠︎",
};

/**
 * Create a small utility shared by plain and ansi formats.
 */
function plaintextCreator(indents: number) {
    let broke = false;

    return {
        text(value: string) {
            if (broke) {
                broke = false;
                return `\n${"".padStart(indents * INDENT_SPACES)}${value}`;
            }
            return value;
        },

        break() {
            broke = true;
            return "";
        },

        indent(producer: () => string) {
            indents++;
            const result = producer();
            indents--;
            return result;
        },
    };
}

function statusIcon(status: Lifecycle.Status) {
    return LifecycleIcons[status] ?? LifecycleIcons[Lifecycle.Status.Unknown];
}

/**
 * The name of a message's origin, or undefined for an origin that identifies no particular node.
 *
 * The outermost environment is the one every process has, so naming it would label every message of a single-node
 * process without distinguishing anything.
 */
function displayedOrigin(origin: Diagnostic.Origin | undefined) {
    return origin?.parent === undefined ? undefined : origin.name;
}

/**
 * A message's origin, bracketed for display, or nothing for an origin that identifies no particular node.
 */
function originLabel(origin: Diagnostic.Origin | undefined) {
    const name = displayedOrigin(origin);
    return name === undefined ? "" : `[${name}]`;
}

function plainVisitor(indents: number) {
    const creator = plaintextCreator(indents);

    const visitor = {
        ...creator,
        message: message => {
            const formattedValues = ensureIndented(renderDiagnostic(message.values, visitor));
            const origin = originLabel(message.origin);

            return `${formatTime(message.now)} ${LogLevel[message.level].toUpperCase()} ${message.facility} ${
                message.prefix
            }${origin === "" ? "" : `${origin} `}${formattedValues}`;
        },
        entry: (key, _value, render) => `${key === undefined ? "" : creator.text(`${key}: `)}${creator.text(render())}`,
        keylike: names => creator.text(names.join(" ")),
        strong: producer => creator.text(producer()),
        weak: producer => creator.text(producer()),
        error: producer => creator.text(producer()),
        status: (status, producer) => `${creator.text(statusIcon(status))}${producer()}`,
        via: text => creator.text(text),
        added: producer => `${creator.text("+")}${producer()}`,
        deleted: producer => `${creator.text("-")}${producer()}`,
    } satisfies Formatter;

    return visitor;
}

LogFormat.formats.plain = function plain(diagnostic: unknown, indents = 0) {
    return renderDiagnostic(diagnostic, plainVisitor(indents));
};

/**
 * The value an attribute of {@link LogFormat.JSON_LINES} carries for a dictionary entry.
 */
function attributeValue(value: unknown, text: string) {
    switch (typeof value) {
        case "boolean":
        case "string":
            return value;

        case "number":
            return Number.isFinite(value) ? value : text;

        case "undefined":
            return null;
    }

    if (value === null) {
        return null;
    }

    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.toISOString();
    }

    return text;
}

/**
 * Marks an attribute key that occurred with different values.
 */
const CONFLICT = Symbol("conflicting attribute");

LogFormat.formats.json = function json(diagnostic: unknown, indents = 0) {
    if (!isObject(diagnostic) || Diagnostic.presentationOf(diagnostic) !== Diagnostic.Presentation.Message) {
        return LogFormat.formats.plain(diagnostic, indents);
    }
    const messageValue = valueFor(diagnostic);
    if (!isObject(messageValue)) {
        return LogFormat.formats.plain(diagnostic, indents);
    }
    const { now, level, facility, values, origin } = Diagnostic.message(messageValue);

    const plain = plainVisitor(indents);
    const attributes = new Map<string, unknown>();
    let depth = 0;

    function belowAttributeLevel(producer: DiagnosticProducer) {
        depth++;
        const result = producer();
        depth--;
        return result;
    }

    function addAttribute(key: string, value: unknown) {
        if (depth > 0) {
            return;
        }
        if (attributes.has(key) && attributes.get(key) !== value) {
            value = CONFLICT;
        }
        attributes.set(key, value);
    }

    const visitor = {
        ...plain,

        indent: producer => plain.indent(() => belowAttributeLevel(producer)),

        entry: (key, value, render) => {
            if (key === undefined) {
                return plain.entry(key, value, render);
            }
            let text = "";
            const result = plain.entry(key, value, () => (text = belowAttributeLevel(render)));
            addAttribute(key, attributeValue(value, text));
            return result;
        },

        keylike: names => {
            for (const name of names) {
                addAttribute(name, true);
            }
            return plain.keylike(names);
        },
    } satisfies Formatter;

    const message = ensureIndented(renderDiagnostic(values, visitor));
    const recorded = [...attributes].filter(([, value]) => value !== CONFLICT);

    return JSON.stringify({
        time: now.toISOString(),
        level: LogLevel[level],
        facility,
        origin: displayedOrigin(origin),
        message,
        attributes: recorded.length ? Object.fromEntries(recorded) : undefined,
    });
};

const ANSI_CODES = {
    reset: 0,
    bold: 1,
    dim: 2,
    red: 31,
    green: 32,
    yellow: 33,
    blue: 34,
    magenta: 35,
    cyan: 36,
    white: 37,
    default: 39,
    gray: 90,
};

type AnsiCode = "normal" | keyof typeof ANSI_CODES;

function ansiEscape(...codes: AnsiCode[]) {
    const numbers = [];
    for (const code of codes) {
        if (code === "normal") {
            continue;
        }
        const number = ANSI_CODES[code];
        if (number === undefined) {
            throw new InternalError(`Invalid ANSI code ${code}`);
        }
        numbers.push(number);
    }
    if (!numbers.length) {
        return "";
    }
    return `\u001b[${numbers.join(";")}m`;
}

interface Style {
    color?: "default" | keyof typeof ANSI_CODES;
    dim?: boolean;
    bold?: boolean;
}

const Styles = {
    default: { color: "default" },
    prefix: { color: "default", dim: true },
    facility: { color: "gray", bold: true },
    origin: { color: "cyan" },
    debug: { color: "gray" },
    info: { color: "default" },
    notice: { color: "green" },
    warn: { color: "yellow" },
    error: { color: "red" },
    fatal: { color: "red", bold: true },
    key: { color: "blue" },
    value: { color: "default", dim: true },
    strong: { bold: true },
    weak: { dim: true },
    ballotCheck: { color: "green" },
    ballotCross: { color: "red" },
    unknown: { color: "gray" },
    inactive: { color: "gray" },
    initializing: { color: "yellow" },
    active: { color: "green" },
    crashed: { color: "red" },
    destroying: { color: "gray" },
    destroyed: { color: "gray" },
    via: { color: "magenta" },
    added: { color: "green" },
    deleted: { color: "red" },
} as const satisfies Record<string, Style>;

type StyleName = keyof typeof Styles;

LogFormat.formats.ansi = function ansi(diagnostic: unknown, indents = 0) {
    let baseStyleChanged = false;
    const creator = plaintextCreator(indents);
    const currentStyle: Style = {
        color: "default",
        dim: false,
        bold: false,
    };
    const styles: StyleName[] = ["default"];

    function normal(text: string) {
        return style(styles[styles.length - 1] ?? "default", text);
    }

    const formatter = {
        message: ({ now, level, facility, prefix: nestPrefix, values, origin }) => {
            baseStyleChanged = true;
            styles[0] = (LogLevel[level] ?? "default").toLowerCase() as StyleName;

            const prefix = style("prefix", `${formatTime(now)} ${LogLevel[level].toUpperCase().padEnd(6)}`);

            facility = style(
                "facility",
                facility.length > 20
                    ? `${facility.slice(0, 10)}~${facility.slice(facility.length - 9)}`
                    : facility.padEnd(20),
            );

            if (nestPrefix) {
                nestPrefix = style("prefix", nestPrefix);
            }

            const originText = originLabel(origin);
            const originPart = originText === "" ? "" : `${style("origin", originText)} `;

            const formattedValues = ensureIndented(renderDiagnostic(values, formatter));

            return `${prefix} ${facility} ${nestPrefix}${originPart}${formattedValues}`;
        },

        text: text => creator.text(normal(text)),

        indent: producer => creator.indent(producer),

        break: () => {
            // After the first line revert to default styling so e.g. stack traces aren't all red
            if (baseStyleChanged) {
                baseStyleChanged = false;
                styles[0] = "default";
            }

            return creator.break();
        },

        entry: (key, _value, render) => {
            const keyText = key === undefined ? "" : creator.text(style("key", `${key}: `));
            styles.push("value");
            const result = render();
            styles.pop();
            return `${keyText}${result}`;
        },

        keylike: names => creator.text(style("key", names.join(" "))),

        strong: producer => {
            styles.push("strong");
            const result = producer();
            styles.pop();
            return result;
        },

        weak: producer => {
            styles.push("weak");
            const result = producer();
            styles.pop();
            return result;
        },

        error: producer => {
            styles.push("error");
            const result = producer();
            styles.pop();
            return result;
        },

        status: (status, producer) => {
            styles.push(status);
            const result = `${creator.text(style(status, statusIcon(status)))}${producer()}`;
            styles.pop();
            return result;
        },

        via: text => creator.text(style("via", text)),

        added: producer => {
            styles.push("added");
            const result = `${creator.text(style("added", "+"))}${producer()}`;
            styles.pop();
            return result;
        },

        deleted: producer => {
            styles.push("deleted");
            const result = `${creator.text(style("deleted", "-"))}${producer()}`;
            styles.pop();
            return result;
        },
    } satisfies Formatter;

    return renderDiagnostic(diagnostic, formatter) + ansiEscape("reset");

    // Convert a style name into a set of escape codes to transition state
    function escapes(styleName: StyleName) {
        const style = Styles[styleName] as Style;
        if (style === undefined) {
            throw new InternalError(`Invalid ANSI style "${styleName}"`);
        }

        const targetDim = !!style.dim;
        const targetBold = !!style.bold;
        let targetColor = style.color;

        // Compute target color from style stack if not explicit
        if (!targetColor) {
            for (let i = styles.length; i > 0; i--) {
                const color = (Styles[styles[i - 1] ?? "default"] as Style).color;
                if (color) {
                    targetColor = color;
                    break;
                }
            }
        }

        const codes = Array<AnsiCode>();

        if ((!targetDim && currentStyle.dim) || (!targetBold && currentStyle.bold)) {
            // Don't think we can reset dim/bold without full reset
            codes.push("reset");
            currentStyle.dim = false;
            currentStyle.bold = false;
            currentStyle.color = "default";
        }

        if (targetDim !== currentStyle.dim) {
            codes.push("dim");
            currentStyle.dim = true;
        }

        if (targetBold !== currentStyle.bold) {
            codes.push("bold");
            currentStyle.bold = true;
        }

        if (targetColor && targetColor !== currentStyle.color) {
            codes.push(targetColor);
            currentStyle.color = targetColor;
        }

        return ansiEscape(...codes);
    }

    // Apply style codes.  Maintains color state (via escapes) so values must be rendered sequentially as they appear
    function style(style: StyleName, text: string) {
        if (text === "") {
            return text;
        }
        const segments = text.match(/[^✓✔✗✘]+|[✓✔✗✘]/g);
        if (segments === null) {
            throw new InternalError("ANSI text processing regex failure");
        }
        return segments
            .map(segment => {
                let esc;
                switch (segment) {
                    case "✓":
                    case "✔":
                        esc = escapes("ballotCheck");
                        break;

                    case "✗":
                    case "✘":
                        esc = escapes("ballotCross");
                        break;

                    default:
                        esc = escapes(style);
                        break;
                }
                return `${esc}${segment}`;
            })
            .join("");
    }
};

function htmlSpan(type: string, inner: string) {
    return `<span class="matter-log-${type}">${inner}</span>`;
}

LogFormat.formats.html = function html(diagnostic: unknown) {
    function escape(text: string) {
        return text.toString().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    const formatter = {
        message: ({ now, level, facility, prefix, values, origin }) => {
            prefix = escape(prefix).replace(/ /g, "&nbsp;");
            const formattedValues = renderDiagnostic(values, formatter);
            const originText = originLabel(origin);
            const originSpan = originText === "" ? "" : `${htmlSpan("origin", escape(originText))} `;

            return htmlSpan(
                `line ${LogLevel[level].toLowerCase()}`,
                `${htmlSpan("time", formatTime(now))} ${htmlSpan(
                    "level",
                    LogLevel[level].toUpperCase(),
                )} ${htmlSpan("facility", escape(facility))} ${prefix}${originSpan}${formattedValues}`,
            );
        },
        text: escape,
        break: () => "<br/>",
        indent: producer => htmlSpan("indent", producer()),
        entry: (key, _value, render) =>
            `${key === undefined ? "" : `${htmlSpan("key", `${escape(key)}:`)} `}${htmlSpan("value", render())}`,
        keylike: names => htmlSpan("key", escape(names.join(" "))),
        strong: producer => `<em>${producer()}</em>`,
        weak: producer => htmlSpan("weak", producer()),
        error: producer => htmlSpan("error", producer()),
        status: (status, producer) => htmlSpan(`status-${status}`, producer()),
        via: text => htmlSpan("via", escape(text)),
        added: producer => htmlSpan("added", producer()),
        deleted: producer => htmlSpan("deleted", producer()),
    } satisfies Formatter;

    return renderDiagnostic(diagnostic, formatter);
};

/**
 * Render a value based on its JS type.
 */
function renderValue(value: unknown, formatter: Formatter, squash: boolean): string {
    if (value === undefined) {
        return formatter.text("undefined");
    }
    if (value === null) {
        return formatter.text("null");
    }
    if (Bytes.isBytes(value)) {
        return formatter.text(Bytes.toHex(value));
    }
    if (value instanceof Error) {
        return renderDiagnostic(Diagnostic.error(value), formatter);
    }
    if (typeof value === "object" && Symbol.iterator in value && !(value instanceof String)) {
        const list = sequenceToList(value as Iterable<unknown>);
        if (!list.length) {
            return "";
        }
        if (list.length > 1) {
            return renderList(list, formatter);
        }
        const first = valueFor(list[0]) as unknown[];
        return first
            .map(e => {
                if (typeof e === "string" && !squash) {
                    e = e.trim();
                }
                return renderDiagnostic(e, formatter);
            })
            .filter(e => e.length > 0)
            .join(squash ? "" : " ");
    }
    if (value instanceof Date) {
        return formatter.text(formatTime(value));
    }
    if (typeof value === "object") {
        if (value instanceof String) {
            return value.toString();
        }
        return formatter.text(serialize(value) ?? "undefined");
    }
    if (typeof value === "function") {
        return renderDiagnostic(value(), formatter);
    }

    const text = typeof value === "string" || value instanceof String ? value : value.toString().trim();
    if (!text.includes("\n")) {
        return formatter.text(text as string);
    }

    return renderList(text.split("\n"), formatter);
}

function renderList(value: Iterable<unknown>, formatter: Formatter) {
    const parts = Array<string>();

    for (const v of value) {
        parts.push(renderDiagnostic(v, formatter));
        formatter.break();
    }

    return parts.join("");
}

function renderIndentedList(value: Iterable<unknown>, formatter: Formatter) {
    return formatter.indent(() => {
        return renderList(value, formatter);
    });
}

function renderDictionary(value: object, formatter: Formatter) {
    const entries = value instanceof Map ? value.entries() : Object.entries(value);

    const parts = [];
    for (const [k, v] of entries) {
        const suppressKey = isObject(v) && Diagnostic.presentationOf(v) === "flag";
        if (suppressKey && !flagNamesOf(valueFor(v)).length) {
            continue;
        }
        if (parts.length) {
            parts.push(" ");
        }
        const produced = typeof v === "function" ? v() : v;
        parts.push(
            formatter.entry(suppressKey ? undefined : String(k), produced, () => renderDiagnostic(produced, formatter)),
        );
    }

    return parts.join("").trimEnd();
}

/**
 * The names of a flag value ({@link Diagnostic.flag}).  An empty string has no name.
 */
function flagNamesOf(value: unknown): readonly string[] {
    if (Array.isArray(value)) {
        return value.map(String);
    }
    return value === "" ? [] : [String(value)];
}

function valueFor(value: unknown) {
    // Walk the proxy chain in lockstep with presentationFor: unwrap presentation-less proxies, but stop at the level
    // that declares a presentation and return its value, so the value matches the presentation the switch acts on.
    while (typeof value === "object" && value !== null && Diagnostic.value in value) {
        const proxied = Diagnostic.valueOf(value);
        if (proxied === value) {
            throw new InternalError("Diagnostic value proxies to itself");
        }
        if (Diagnostic.presentation in value) {
            return proxied;
        }
        value = proxied;
    }
    return value;
}

function presentationFor(value: unknown) {
    if (typeof value !== "object" || value === null) {
        return;
    }
    if (Diagnostic.presentation in value) {
        return Diagnostic.presentationOf(value);
    }
    const proxied = Diagnostic.valueOf(value);
    if (proxied && proxied !== value) {
        if (proxied === value) {
            throw new InternalError("Diagnostic value proxies to itself");
        }
        return presentationFor(proxied);
    }
}

/**
 * Render a value with presentation support
 */
function renderDiagnostic(value: unknown, formatter: Formatter, ignorePresentation?: boolean): string {
    const presentation = ignorePresentation ? undefined : presentationFor(value);

    const logValue = valueFor(value);
    if (logValue === value) {
        // Ignore presentation when we recurse or it would be an infinite loop
        ignorePresentation = true;
    } else {
        ignorePresentation = undefined;
        value = logValue;
    }

    switch (presentation) {
        case undefined:
            return renderValue(value, formatter, false);

        case "message":
            if (value === undefined || value === null) {
                throw new ImplementationError("Diagnostic message is not an object");
            }
            return formatter.message(Diagnostic.message(value));

        case "list":
            if (typeof (value as Iterable<unknown>)?.[Symbol.iterator] !== "function") {
                throw new ImplementationError("Diagnostic list is not iterable");
            }
            return renderIndentedList(value as Iterable<unknown>, formatter);

        case "squash":
            return renderValue(value, formatter, true);

        case "strong":
            return formatter.strong(() => renderDiagnostic(value, formatter, ignorePresentation));

        case "weak":
            return formatter.weak(() => renderDiagnostic(value, formatter, ignorePresentation));

        case "added":
            return formatter.added(() => renderDiagnostic(value, formatter, ignorePresentation));

        case "deleted":
            return formatter.deleted(() => renderDiagnostic(value, formatter, ignorePresentation));

        case "flag": {
            const names = flagNamesOf(value);
            return names.length ? formatter.keylike(names) : "";
        }

        case "error":
            return formatter.error(() => renderDiagnostic(value, formatter, ignorePresentation));

        case "via":
            return formatter.via(`${value}`);

        case "dictionary":
            if (typeof value !== "object") {
                throw new ImplementationError("Diagnostic dictionary is not an object");
            }
            return renderDictionary(value as object, formatter);

        case Lifecycle.Status.Unknown:
        case Lifecycle.Status.Inactive:
        case Lifecycle.Status.Initializing:
        case Lifecycle.Status.Active:
        case Lifecycle.Status.Crashed:
        case Lifecycle.Status.Destroyed:
            return formatter.status(presentation, () => renderDiagnostic(value, formatter, ignorePresentation));

        default:
            throw new ImplementationError(`Unsupported diagnostic presentation "${presentation}"`);
    }
}

/**
 * Group items in an iterable based on their presentation.  The result is then
 * appropriate for rendering as a list.
 */
function sequenceToList(sequence: Iterable<unknown>) {
    let group: unknown[] | undefined;
    const list = Array<unknown[]>();
    for (const value of sequence) {
        if (presentationFor(value) === "list") {
            group = undefined;
            list.push(value as unknown[]);
            continue;
        }
        if (!group) {
            list.push((group = [value]));
        } else {
            group.push(value);
        }
    }
    return list;
}

function formatTime(time: Date) {
    return `${time.getFullYear()}-${(time.getMonth() + 1).toString().padStart(2, "0")}-${time
        .getDate()
        .toString()
        .padStart(2, "0")} ${time.getHours().toString().padStart(2, "0")}:${time
        .getMinutes()
        .toString()
        .padStart(2, "0")}:${time.getSeconds().toString().padStart(2, "0")}.${time
        .getMilliseconds()
        .toString()
        .padStart(3, "0")}`;
}

/**
 * Multiline messages should always have whitespace as the first character after newlines.  Ensure this is so.
 */
function ensureIndented(text: string) {
    if (text.match(/\n\S/)) {
        return text.replace(/\n/g, "\n  ");
    }
    return text;
}

if (MatterError.formatterFor === MatterError.defaultFormatterFactory) {
    MatterError.formatterFor = LogFormat;
}

if (typeof MatterHooks !== "undefined") {
    MatterHooks.messageAndStackFor = (error: unknown, parentStack?: string[]) => {
        const { message, stack, stackLines } = Diagnostic.messageAndStackFor(error, parentStack);

        let stackStr;
        if (stack) {
            stackStr = stack.map(frame => LogFormat.formats.ansi(frame).trim()).join("\n");
        }

        return { message, stack: stackStr, stackLines };
    };
}
