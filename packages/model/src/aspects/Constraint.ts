/**
 * @license
 * Copyright 2022-2026 Matter.js Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Lexer } from "#parser/Lexer.js";
import type { BasicToken } from "#parser/Token.js";
import { TokenStream } from "#parser/TokenStream.js";
import { camelize, isObject } from "@matter/general";
import { FieldValue } from "../common/index.js";
import { Aspect } from "./Aspect.js";

namespace Functions {
    export function minOf(args: unknown[]) {
        return extreme(args, (candidate, current) => candidate < current);
    }

    export function maxOf(args: unknown[]) {
        return extreme(args, (candidate, current) => candidate > current);
    }

    /** The argument a comparison prefers, comparing numbers and bigints alike; undefined without a numeric argument */
    function extreme(args: unknown[], prefer: (candidate: number | bigint, current: number | bigint) => boolean) {
        let result: number | bigint | undefined;
        for (const arg of args) {
            if (typeof arg !== "number" && typeof arg !== "bigint") {
                continue;
            }
            if (result === undefined || prefer(arg, result)) {
                result = arg;
            }
        }
        return result;
    }
}

function isFunction(name: string): name is keyof typeof Functions {
    return Object.hasOwn(Functions, name);
}

/**
 * An operational view of constraints as defined by the Matter specification.
 *
 * A "constraint" limits possible data values.
 */
export class Constraint extends Aspect<Constraint.Definition> implements Constraint.Ast {
    /**
     * Indicates that the constraint is explicitly unconstrained.  This prevents inheritance of constraints from
     * shadow/base models via {@link extend}.
     */
    none?: boolean;

    desc?: boolean;
    value?: Constraint.Expression;
    min?: Constraint.Expression;
    max?: Constraint.Expression;
    in?: FieldValue;
    entry?: Constraint;
    cpMax?: number;
    parts?: Constraint[];

    /**
     * Initialize from a Constraint.Definition or the constraint DSL defined by the Matter Specification.
     */
    constructor(definition: Constraint.Definition) {
        super(definition);

        let ast;
        switch (typeof definition) {
            case "string":
                // The spec designates a "0b000xxxxx" syntax for specifying constraints as bitmasks.  Through 1.3 we
                // only see this on bitmaps which constrain fine using the bit definitions.  So just ignore it. We also
                // handle one invalid case where there is no "0b" or "0x" prefix on a mask
                if (
                    // Mask
                    definition.match(/^0b[0x ]+$/) ||
                    // Hack to identify mask without 0b prefix
                    (definition.startsWith("00") && definition.includes("x") && definition.match(/^[0x ]+$/))
                ) {
                    break;
                }

                ast = Parser.parse(this, definition);
                break;

            case "number":
                ast = { value: definition };
                break;

            default:
                ast = definition;
                if (ast?.definition) {
                    this.definition = ast.definition;
                }
                break;
        }

        if (!ast) {
            this.isEmpty = true;
            return;
        }

        this.none = ast.none;
        this.desc = ast.desc;
        this.value = ast.value;
        this.min = ast.min;
        this.max = ast.max;
        this.in = ast.in;
        this.entry = ast.entry === undefined ? undefined : new Constraint(ast.entry);
        this.cpMax = ast.cpMax;
        this.parts = ast.parts?.length ? ast.parts.map(p => new Constraint(p)) : undefined;

        this.isEmpty =
            this.none === undefined &&
            this.desc === undefined &&
            this.value === undefined &&
            this.min === undefined &&
            this.max === undefined &&
            this.in === undefined &&
            this.entry === undefined &&
            this.cpMax === undefined &&
            this.parts === undefined;

        this.freeze();
    }

    override extend(other: Constraint) {
        if (other.isEmpty) {
            return this;
        }

        if (other.none) {
            return other;
        }

        if (this.isEmpty) {
            return other;
        }

        return new Constraint({
            desc: other.desc ?? this.desc,
            value: other.value ?? this.value,
            min: other.min ?? this.min,
            max: other.max ?? this.max,
            in: other.in ?? this.in,
            entry: other.entry ?? this.entry,
            cpMax: other.cpMax ?? this.cpMax,
            parts: other.parts ?? this.parts,
        });
    }

    /**
     * Test a value against a constraint.  Does not recurse into arrays.
     */
    test(value: FieldValue, nameResolver?: (name: string) => unknown): boolean {
        const valueOf = (expression: Constraint.Expression | undefined, raw = false) =>
            evaluate(expression, nameResolver, raw);

        if (value === undefined) {
            return false;
        }

        if (this.in) {
            let set = valueOf(this.in, true);
            if (!Array.isArray(set)) {
                set = set === undefined ? [] : [set];
            }
            return (set as unknown[]).indexOf(value) !== -1;
        }

        const v = valueOf(this.value);
        if (v === value) {
            return true;
        }

        // Support bigint/number cross-type matching (e.g., valueOf returns bigint
        // for large exponents, but the tested value may be a number, or vice versa)
        if (
            (typeof v === "bigint" && typeof value === "number") ||
            (typeof v === "number" && typeof value === "bigint")
        ) {
            // oxlint-disable-next-line eqeqeq -- cross-type bigint/number comparison
            if (v == value) {
                return true;
            }
        }

        if (v !== undefined || value === null) {
            return false;
        }

        if (this.min !== undefined && this.min !== null) {
            const min = valueOf(this.min);
            if (min !== undefined && min !== null && min > value) {
                return false;
            }
        }

        if (this.max !== undefined && this.max !== null) {
            const max = valueOf(this.max);
            if (max !== undefined && max !== null && max < value) {
                return false;
            }
        }

        if (this.parts?.every(part => part.test(value, nameResolver) === false)) {
            return false;
        }

        return true;
    }

    override toString() {
        if (!this.valid && this.definition) {
            return this.definition.toString();
        }
        return Serializer.serialize(this);
    }

    protected override freeze() {
        if (this.parts) {
            Object.freeze(this.parts);
        }
        super.freeze();
    }
}

export namespace Constraint {
    export type NumberOrIdentifier = number | string;

    /**
     * What a constraint does with the value a name denotes.
     *
     * The position decides what may answer the name.  A bound is compared against the value, so a single name in one
     * may denote a value of the constrained type as well as an element of the record.  The operand of "in" names the
     * element holding the values allowed, so a value of the constrained type never answers it.
     *
     * @see {@link MatterSpecification.v161.Core} § 7.18.3
     */
    export type NamePosition = "bound" | "set";

    /** A name a constraint states, and what the constraint does with the value it denotes */
    export interface Reference {
        path: string[];
        position: NamePosition;
    }

    /**
     * The path an expression names: the segments of a complete member access, the one segment of a bare name, or
     * undefined for an expression that computes a value.
     *
     * Both operands of "." name elements: the lhs names one the scope resolves and the rhs a member of it.  An access
     * to a computed value states no path, because the rhs then names a member of whatever the expression evaluates to
     * and no scope resolves it.  Each operand of an access is judged by this in turn, so a bare name answering it is
     * what lets a named operand be told from a computed one.
     *
     * @see {@link MatterSpecification.v161.Core} § 7.18.3.4
     */
    export function accessPathOf(expression: Expression): string[] | undefined {
        if (expression === null || typeof expression !== "object" || Array.isArray(expression)) {
            return;
        }

        if ("lhs" in expression) {
            if (expression.type !== ".") {
                return;
            }

            const lhs = accessPathOf(expression.lhs);
            const rhs = accessPathOf(expression.rhs);
            if (lhs === undefined || rhs === undefined) {
                return;
            }

            return [...lhs, ...rhs];
        }

        const name = FieldValue.referenced(expression);
        return name === undefined ? undefined : [name];
    }

    /**
     * Whether the constraint states a member access no evaluation can take.
     *
     * A member access evaluates only where the value before "." is a record and the name after it a member of one.
     * Where either operand is computed, or the path reaches a member of a member, the access denotes nothing and the
     * bound holding it admits every value.  The specification states no such constraint; the grammar permits one.
     *
     * The entry constraint of a list bounds the entries and is judged in the entry's own scope, so an access it holds
     * is not among these.
     *
     * @see {@link MatterSpecification.v161.Core} § 7.18.3.4
     */
    export function hasUnevaluableAccess(constraint: Ast): boolean {
        function inExpression(expression: Expression | undefined): boolean {
            if (expression === null || typeof expression !== "object") {
                return false;
            }

            if (Array.isArray(expression)) {
                return expression.some(inExpression);
            }

            if ("args" in expression) {
                return expression.args.some(inExpression);
            }

            if ("lhs" in expression) {
                if (expression.type === ".") {
                    // An access takes one member of one element.  A deeper path states a member of a member, which
                    // the specification does not define and no evaluation takes
                    return accessPathOf(expression)?.length !== 2;
                }
                return inExpression(expression.lhs) || inExpression(expression.rhs);
            }

            return false;
        }

        function inAst(ast: Ast): boolean {
            return (
                inExpression(ast.value) ||
                inExpression(ast.min) ||
                inExpression(ast.max) ||
                inExpression(ast.in) ||
                (ast.parts ?? []).some(inAst)
            );
        }

        return inAst(constraint);
    }

    /**
     * Every name a constraint states that a scope resolves, in definition order, with what the constraint does with
     * it.
     *
     * A name the constraint qualifies with "." states the path to a member rather than a name of the surrounding
     * scope, so it arrives as the segments of that path.  The member an access names is not among these: it belongs
     * to whatever the access is taken from rather than to any scope.  A path resolves only if every segment does: a bound naming
     * a member its type does not define states no bound, just as an unknown element does.
     *
     * The entry constraint of a list bounds the entries, so the names it states belong to the type of the entry.  They
     * are not among these; {@link Ast.entry} states them and resolves in the entry's own scope.
     *
     * @see {@link MatterSpecification.v161.Core} § 7.18.3.4
     */
    export function referencesOf(constraint: Ast): Reference[] {
        const references = new Array<Reference>();

        function addExpression(expression: Expression | undefined, position: NamePosition) {
            if (expression === null || typeof expression !== "object") {
                return;
            }

            if (Array.isArray(expression)) {
                for (const member of expression) {
                    addExpression(member, position);
                }
                return;
            }

            if ("args" in expression) {
                for (const arg of expression.args) {
                    addExpression(arg, position);
                }
                return;
            }

            if ("lhs" in expression) {
                if (expression.type !== ".") {
                    addExpression(expression.lhs, position);
                    addExpression(expression.rhs, position);
                    return;
                }

                const path = accessPathOf(expression);
                if (path !== undefined) {
                    references.push({ path, position });
                }

                // An access no evaluation can take states no name either: {@link hasUnevaluableAccess} reports the
                // access itself rather than the names inside one
                return;
            }

            const name = FieldValue.referenced(expression);
            if (name !== undefined) {
                references.push({ path: [name], position });
            }
        }

        function addAst(ast: Ast) {
            addExpression(ast.value, "bound");
            addExpression(ast.min, "bound");
            addExpression(ast.max, "bound");
            addExpression(ast.in, "set");

            for (const part of ast.parts ?? []) {
                addAst(part);
            }
        }

        addAst(constraint);

        return references;
    }

    export const KEYWORDS = ["in", "min", "max", "to", "all", "none", "desc", "true", "false"] as const;

    export const keywords = new Set<string>(KEYWORDS);

    /**
     * Parsed constraint.
     */
    export type Ast = {
        /**
         * Indicates the element is explicitly unconstrained.  Prevents inheritance of constraints from shadow/base
         * models.
         */
        none?: boolean;

        /**
         * Indicates constraint is defined in prose and cannot be enforced automatically.
         */
        desc?: boolean;

        /**
         * Constant value.
         */
        value?: Expression;

        /**
         * Lower bound on value or sequence length.
         */
        min?: Expression;

        /**
         * Upper bound on value or sequence length.
         */
        max?: Expression;

        /**
         * Require set membership for the value.
         */
        in?: FieldValue;

        /**
         * Constraint on list child element.
         */
        entry?: Ast;

        /**
         * Constraint on codepoints in a string.
         */
        cpMax?: number;

        /**
         * List of sub-constraints in a sequence.
         */
        parts?: Ast[];
    };

    /**
     * Parsed binary operator.
     */
    export interface BinaryOperator {
        type: "+" | "-" | "*" | "/" | "." | "^";

        lhs: Expression;

        rhs: Expression;
    }

    /**
     * Parsed function.
     */
    export interface Function {
        type: "maxOf" | "minOf";

        args: Expression[];
    }

    /**
     * Parsed expression.
     */
    export type Expression = FieldValue | BinaryOperator | Function;

    /**
     * The number an expression computes from numbers alone, such as the "2^62" of "max 2^62" or "(2^62) - 1", or
     * undefined if it names a value or states a unit, which only the value it is compared with gives a number.
     */
    export function constantOf(expression: Expression | FieldValue.Open | undefined): number | bigint | undefined {
        if (!isComputed(expression) || !isLiteral(expression)) {
            return;
        }
        const value = evaluate(expression, undefined);
        if (typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value))) {
            return value;
        }
    }

    /** An expression whose every operand is a number it states, so no name or unit reaches the evaluator */
    function isLiteral(expression: Expression): boolean {
        if (typeof expression === "number" || typeof expression === "bigint") {
            return true;
        }
        if (!isComputed(expression)) {
            return false;
        }
        if ("args" in expression) {
            return expression.args.every(isLiteral);
        }
        return isLiteral(expression.lhs) && isLiteral(expression.rhs);
    }

    /**
     * Whether an expression computes its value by an operator or a function rather than stating it.
     */
    export function isComputed(
        expression: Expression | FieldValue.Open | undefined,
    ): expression is BinaryOperator | Function {
        return typeof expression === "object" && expression !== null && ("lhs" in expression || "args" in expression);
    }

    /**
     * These are all ways to describe a constraint.
     */
    export type Definition = (Ast & { definition?: Definition }) | string | number | undefined;
}

namespace Serializer {
    export function serialize(ast: Constraint.Ast): string {
        if (ast.parts) {
            return ast.parts.map(serialize).join(", ");
        }
        if (ast.entry) {
            return `${serializeAtom(ast)}[${serialize(ast.entry)}]`;
        }
        if (ast.cpMax) {
            return `${serializeAtom(ast)}{${ast.cpMax}}`;
        }
        return serializeAtom(ast);
    }

    function serializeValue(value: Constraint.Expression, inExpr = false): string {
        if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Date) {
            return FieldValue.serialize(value);
        }

        // A field named like a keyword, such as the Min of a range struct, only parses back as a reference while it
        // keeps the capital of its definition
        if (FieldValue.is(value, FieldValue.reference)) {
            const { name } = value as FieldValue.Reference;
            if (Constraint.keywords.has(name)) {
                return `${name[0].toUpperCase()}${name.slice(1)}`;
            }
        }

        switch (value.type) {
            case "+":
            case "-":
            case "*":
            case "/":
            case ".":
            case "^":
                const sep = value.type === "." || value.type === "^" ? "" : " ";
                const sum = `${serializeValue(value.lhs, true)}${sep}${value.type}${sep}${serializeValue(value.rhs, true)}`;
                if (inExpr) {
                    // Ideally only add parenthesis if precedence requires.  But nested expressions are not used
                    // anywhere as yet (and probably won't be) so don't try to be fancy, just correct
                    return `(${sum})`;
                }
                return sum;

            default:
                if (isFunction(value.type)) {
                    return `${value.type}(${(value as Constraint.Function).args.map(value => serializeValue(value)).join(", ")})`;
                }

                return FieldValue.serialize(value as FieldValue);
        }
    }

    function serializeAtom(ast: Constraint.Ast) {
        if (ast.none) {
            return "none";
        }

        if (ast.desc) {
            return "desc";
        }

        if (ast.value !== undefined && ast.value !== null) {
            return `${serializeValue(ast.value)}`;
        }

        if (ast.min !== undefined && ast.min !== null) {
            if (ast.max === undefined || ast.max === null) {
                return `min ${serializeValue(ast.min)}`;
            }
            return `${serializeValue(ast.min)} to ${serializeValue(ast.max)}`;
        }

        if (ast.max !== undefined && ast.max !== null) {
            return `max ${serializeValue(ast.max)}`;
        }

        if (ast.in !== undefined) {
            return `in ${serializeValue(ast.in)}`;
        }

        return "all";
    }
}

namespace Parser {
    const lexer = new Lexer(Constraint.KEYWORDS);

    export function parse(constraint: Constraint, definition: string): Constraint.Ast {
        const tokens = TokenStream(lexer.lex(definition, (code, message) => constraint.error(code, message)));

        const result = parseParts();

        if (tokens.token && tokens.token?.type !== ",") {
            unexpected();
        }

        return result;

        function unexpected() {
            constraint.error("UNEXPECTED_CONSTRAINT_TOKEN", `Unexpected ${tokens.description}`);
        }

        function parseParts(): Constraint.Ast {
            const parts = Array<Constraint.Ast>();

            while (true) {
                const part = parsePart();

                if (part !== undefined) {
                    parts.push(part);
                }

                if (tokens.done) {
                    break;
                }

                if (tokens.token?.type !== ",") {
                    break;
                }

                tokens.next();
            }

            if (!parts.length) {
                return {};
            }

            if (parts.length === 1) {
                return parts[0];
            }

            return { parts };
        }

        function parsePart(): Constraint.Ast | undefined {
            const result = parsePartWithoutSubconstraint();

            if (result === undefined) {
                return result;
            }

            switch (tokens.token?.type) {
                case "[":
                    {
                        tokens.next();

                        const entry = parseParts();

                        if (tokens.token?.type !== ("]" as any)) {
                            constraint.error("MISSING_ENTRY_END", 'Entry constraint does not end with "]"');
                        }

                        tokens.next();

                        if (entry !== undefined) {
                            result.entry = entry;
                        }
                    }
                    break;

                case "{":
                    {
                        tokens.next();

                        if (tokens.token?.type !== ("value" as any)) {
                            constraint.error(
                                "MISSING_CODEPOINT_MAX",
                                "Codepoint constraint does not specify maximum codepoint length",
                            );
                            if (tokens.peeked?.type === "}") {
                                tokens.next();
                            }
                        } else {
                            result.cpMax = FieldValue.countValue((tokens.token as unknown as BasicToken.Number).value);
                            tokens.next();
                        }

                        if (tokens.token?.type !== ("}" as any)) {
                            constraint.error("MISSING_CODEPOINT_END", 'Codepoint constraint does not end with "}"');
                        }

                        tokens.next();
                    }
                    break;
            }

            return result;
        }

        function parsePartWithoutSubconstraint(): Constraint.Ast | undefined {
            const { token } = tokens;

            if (!token) {
                return;
            }

            switch (token.type) {
                case "desc":
                    tokens.next();
                    return { desc: true };

                case "none":
                    tokens.next();
                    return { none: true };

                case "all":
                    tokens.next();
                    return {};

                case "min":
                case "max":
                    tokens.next();
                    return parseSingleBound(token.type);

                case "in":
                    tokens.next();
                    if (tokens.token?.type === "word") {
                        const name = tokens.token.value;
                        tokens.next();
                        return { in: FieldValue.Reference(camelize(name)) };
                    }
                    constraint.error("MISSING_IN_FIELD", 'Expected field name to follow "in"');
                    break;
            }

            const value = parseExpression();

            if (value === undefined || tokens.token?.type !== "to") {
                return { value };
            }

            tokens.next();

            const max = parseExpression();
            if (max === undefined) {
                constraint.error("MISSING_UPPER_BOUND", `"to" must be followed by upper boundary value`);
                return;
            }

            return {
                min: value,
                max,
            };
        }

        function parseSingleBound(kind: "min" | "max"): Constraint.Ast | undefined {
            const bound = parseExpression();
            if (bound === undefined) {
                constraint.error("MISSING_SINGLE_BOUND", `"${kind}" must be followed by boundary value`);
                return;
            }
            return { [kind]: bound };
        }

        // Precedence-climbing expression parser: ^ and . (highest) > * / > + -
        function parseExpression(): Constraint.Expression | undefined {
            return parseAdditive();
        }

        function parseAdditive(): Constraint.Expression | undefined {
            let value = parseMultiplicative();
            if (value === undefined) {
                return value;
            }
            while (tokens.token?.type === "+" || tokens.token?.type === "-") {
                const type = tokens.token.type;
                tokens.next();
                const rhs = parseMultiplicative();
                if (rhs === undefined) {
                    constraint.error("MISSING_RIGHT_OPERAND", `Missing operand after "${type}"`);
                    return;
                }
                value = { type, lhs: value, rhs };
            }
            return value;
        }

        function parseMultiplicative(): Constraint.Expression | undefined {
            let value = parsePower();
            if (value === undefined) {
                return value;
            }
            while (tokens.token?.type === "*" || tokens.token?.type === "/") {
                const type = tokens.token.type;
                tokens.next();
                const rhs = parsePower();
                if (rhs === undefined) {
                    constraint.error("MISSING_RIGHT_OPERAND", `Missing operand after "${type}"`);
                    return;
                }
                value = { type, lhs: value, rhs };
            }
            return value;
        }

        function parsePower(): Constraint.Expression | undefined {
            let value = parsePrimary();
            if (value === undefined) {
                return value;
            }
            while (tokens.token?.type === "^" || tokens.token?.type === ".") {
                const type = tokens.token.type;
                tokens.next();
                const rhs = parsePrimary();
                if (rhs === undefined) {
                    constraint.error("MISSING_RIGHT_OPERAND", `Missing operand after "${type}"`);
                    return;
                }
                value = { type, lhs: value, rhs };
            }
            return value;
        }

        function parsePrimary(): Constraint.Expression | undefined {
            const value = parseValueExpression();

            // Handle function calls like maxOf(...)
            if (value !== undefined && tokens.token?.type === "(") {
                const functionName = FieldValue.referenced(value);
                if (functionName === undefined) {
                    unexpected();
                    return;
                }

                tokens.next();
                if (!isFunction(functionName)) {
                    constraint.error("UNKNOWN_FUNCTION", `Unknown function "${functionName}"`);
                    return;
                }

                const args = Array<Constraint.Expression>();
                while ((tokens.token?.type as BasicToken.Operator) !== ")") {
                    const expr = parseExpression();
                    if (expr === undefined) {
                        return;
                    }
                    args.push(expr);
                    switch (tokens.token?.type as BasicToken.Operator) {
                        case ",":
                            tokens.next();
                            break;

                        case ")":
                            break;

                        default:
                            unexpected();
                            return;
                    }
                }
                tokens.next();
                return {
                    type: functionName,
                    args,
                };
            }

            return value;
        }

        function parseValueExpression(): Constraint.Expression | undefined {
            const { token } = tokens;

            if (token === undefined) {
                return;
            }

            switch (token.type) {
                case "value":
                    tokens.next();
                    return token.value;

                case "true":
                    tokens.next();
                    return true;

                case "false":
                    tokens.next();
                    return false;

                case "word":
                    const ref = FieldValue.Reference(camelize(token.value));
                    tokens.next();
                    return ref;

                case "-":
                case "+": {
                    tokens.next();

                    let number = tokens.token?.type === "value" ? tokens.token.value : undefined;

                    if (number !== undefined) {
                        tokens.next();

                        if (token.type === "-") {
                            if (typeof number === "number" || typeof number === "bigint") {
                                number = -number;
                            } else if (
                                FieldValue.is(number, FieldValue.percent) ||
                                FieldValue.is(number, FieldValue.celsius)
                            ) {
                                (number as FieldValue.Percent | FieldValue.Celsius).value *= -1;
                            } else {
                                number = undefined;
                            }
                        }
                    }

                    if (number === undefined) {
                        constraint.error("MISSING_NUMBER", `Unary "${token.type}" not followed by numeric value`);
                        return;
                    }

                    return number;
                }

                case "(": {
                    tokens.next();

                    const result = parseExpression();
                    if (tokens.token?.type !== ")") {
                        constraint.error("MISSING_GROUP_END", 'Group does not end with ")"');
                    }

                    tokens.next();

                    return result;
                }
            }
        }
    }
}

/**
 * The value of an expression a constraint states, such as the "FieldName" of "min FieldName" or the "2^62" of "max 2^62".
 */
function evaluate(
    value: Constraint.Expression | undefined,
    nameResolver: ((name: string) => unknown) | undefined,
    raw = false,
): FieldValue | undefined {
    if (!raw && (typeof value === "string" || Array.isArray(value))) {
        return value.length;
    }
    if (typeof value === "object" && value !== null && "type" in value) {
        const { type } = value;
        switch (type) {
            case FieldValue.reference:
                if (typeof value.name === "string") {
                    value = FieldValue(nameResolver?.(camelize(value.name)));
                    if (isObject(value)) {
                        value = { type: "properties", properties: value as Record<string, FieldValue> };
                    }
                }
                break;

            case "+":
            case "-": {
                const lhs = evaluate(value.lhs, nameResolver);
                const rhs = evaluate(value.rhs, nameResolver);

                // Propagate BigInt if either operand is one (e.g., from exponentiation).
                // The inner type check guards against non-numeric types (e.g. undefined
                // from unresolved references) that would not convert to BigInt.
                if (typeof lhs === "bigint" || typeof rhs === "bigint") {
                    const l = typeof lhs === "number" && Number.isInteger(lhs) ? BigInt(lhs) : lhs;
                    const r = typeof rhs === "number" && Number.isInteger(rhs) ? BigInt(rhs) : rhs;
                    if (typeof l === "bigint" && typeof r === "bigint") {
                        return type === "+" ? l + r : l - r;
                    }
                    return undefined;
                }

                if (typeof lhs === "number" && typeof rhs === "number") {
                    return type === "+" ? lhs + rhs : lhs - rhs;
                }
                return undefined;
            }

            case "*": {
                const lhs = evaluate(value.lhs, nameResolver);
                const rhs = evaluate(value.rhs, nameResolver);
                if (typeof lhs === "bigint" || typeof rhs === "bigint") {
                    const l = typeof lhs === "number" && Number.isInteger(lhs) ? BigInt(lhs) : lhs;
                    const r = typeof rhs === "number" && Number.isInteger(rhs) ? BigInt(rhs) : rhs;
                    if (typeof l === "bigint" && typeof r === "bigint") {
                        return l * r;
                    }
                    return undefined;
                }
                if (typeof lhs === "number" && typeof rhs === "number") {
                    return lhs * rhs;
                }
                return undefined;
            }

            case "/": {
                const lhs = evaluate(value.lhs, nameResolver);
                const rhs = evaluate(value.rhs, nameResolver);
                if (typeof lhs === "number" && typeof rhs === "number") {
                    return lhs / rhs;
                }
                return undefined;
            }

            case "^": {
                const lhs = evaluate(value.lhs, nameResolver);
                const rhs = evaluate(value.rhs, nameResolver);
                if (typeof lhs === "number" && typeof rhs === "number") {
                    // Standard mathematical convention: -a^b means -(a^b), not (-a)^b.
                    // The parser encodes unary minus in the base, so we need to ensure
                    // negative bases are treated as -(|base|^exp)
                    const absLhs = Math.abs(lhs);
                    const result = absLhs ** rhs;

                    // Use BigInt when a result exceeds the JS safe integer range for precision; only a whole base and
                    // a non-negative whole exponent have an exact BigInt power
                    if (
                        result > Number.MAX_SAFE_INTEGER &&
                        Number.isInteger(absLhs) &&
                        Number.isInteger(rhs) &&
                        rhs >= 0
                    ) {
                        const bigResult = BigInt(absLhs) ** BigInt(rhs);
                        return lhs < 0 ? -bigResult : bigResult;
                    }

                    return lhs < 0 ? -result : result;
                }
                return undefined;
            }

            case ".": {
                // The rhs names a member of the lhs, so it stays a name rather than resolving in the scope
                // the lhs resolves in
                const rhs = FieldValue.referenced(value.rhs);
                if (rhs === undefined) {
                    return undefined;
                }

                const object = FieldValue.objectValue(evaluate(value.lhs, nameResolver));
                if (object === undefined) {
                    return undefined;
                }

                // Resolve name in context of object.  We aren't using schema here but Object.hasOwn is
                // sufficient
                const name = camelize(rhs);
                if (Object.hasOwn(object, name)) {
                    return object[name];
                }

                return undefined;
            }

            case "maxOf":
            case "minOf": {
                return Functions[type](value.args.map(value => evaluate(value, nameResolver)));
            }
        }
    }

    return value;
}
