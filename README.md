# `fancy-ts-linter`

A type-aware TypeScript static analyzer and AI-agent hint engine built for automated coding loops. It enforces a strict **Single Exported Function Module** style (`fp-ts` + `monocle-ts` + `newtype-ts` + `ts-pattern`) and emits structured refactoring hints for Domain-Driven Design (DDD), Monads, Optics, and declarative programming.

---

## Core Design Principles

- **One Exported Function per Module:** Every file exposes a single unary function (`export const <domainName> = <fn> satisfies <FnType>`, e.g. a `flow(...)` composition, arrow function, or helper reference) as its sole runtime export (`export type` is allowed).
- **Point-Free & Unary:** All functions have arity `1` (curried unary factories allowed), expression bodies only, zero inline lambdas, zero `pipe(...)`, and no nested `flow(...)`.
- **Mandatory `satisfies` on Export, Inference Inside:** The exported function must pin its contract with `satisfies`; private helpers prefer type inference.
- **Illegal States Unrepresentable:** Prefer `newtype-ts` branded types over raw primitives and Discriminated Union ADTs + `ts-pattern` structural matching over boolean flags.
- **Two-Tier Feedback for AI Loops:**
  - **Tier 1 Hard Errors (`exit 1`):** Must be fixed before the loop passes.
  - **Tier 2 Advisory Hints (`exit 0`):** Architectural, DDD, and declarative upgrades + a full Module Type-Flow Map.

---

## Quick Start

### Installation & Build

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

### CLI Usage

```bash
node bin/fancy-ts-linter.mjs <file-or-dir...> [options]
```

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--tsconfig <path>` | Auto-discovered | Path to `tsconfig.json` for full type resolution & project DAG context |
| `--format <json\|md>` | `json` | `json` (`ProjectAnalysisReport`) or `md` (token-efficient LLM report) |
| `--max-flow-steps <n>` | `10` | Step-count threshold before emitting a `ddd-decomposition` hint |
| `--include-graph` | `false` | Include full `projectGraph` (`nodes`, `edges`, `cycles`, `directories`) in output |
| `--min-pattern-occurrences <n>` | `3` | Minimum distinct files for cross-file pattern discovery |
| `--min-dir-modules <n>` | `3` | Minimum non-barrel modules in a directory for junk-drawer cohesion analysis |
| `--exclude <pattern>` | `[]` | Repeatable glob or substring path pattern to exclude |
| `--allow-pure-constructor <name>` | `[]` | Repeatable pure top-level constructor/combinator callee to allow (e.g. `prismCodec`, `createSlice`) |
| `--allow-immutable-type <name>` | `[]` | Repeatable immutable descriptor type name to allow at top level |
| `--help` | `false` | Show CLI usage |

| Exit Code | Meaning |
| :---: | :--- |
| `0` | Zero Tier 1 hard errors (may still include Tier 2 advisory hints) |
| `1` | One or more Tier 1 hard errors found |
| `2` | Invalid CLI arguments or target file failed to load |

---

## Canonical Module Anatomy

```ts
import { flow } from 'fp-ts/function';
import * as E from 'fp-ts/Either';
import { Newtype, iso } from 'newtype-ts';
import { match, P } from 'ts-pattern';

export type USD = Newtype<{ readonly USD: unique symbol }, number>;
export type Order =
  | { readonly _tag: 'Draft'; readonly subtotal: USD }
  | { readonly _tag: 'Confirmed'; readonly subtotal: number };
export type PriceOrder = (order: Order) => E.Either<string, number>;

const isoUSD = iso<USD>();
const isPositive = (n: number) => n > 0;
const nonPositive = (_: number) => 'Non-positive subtotal';

const validateDraft = flow(
  isoUSD.unwrap,
  E.fromPredicate(isPositive, nonPositive),
);

const normalize = (order: Order) =>
  match(order)
    .with({ _tag: 'Draft', subtotal: P.select() }, validateDraft)
    .with({ _tag: 'Confirmed', subtotal: P.select() }, E.right)
    .exhaustive();

const roundCents = (n: number) => Math.round(n * 100) / 100;

export const priceOrder = flow(
  normalize,
  E.map(roundCents),
) satisfies PriceOrder;
```

---

## Tier 1: Hard-Error Rules (`exit 1`)

| Rule ID | Category | Enforced Invariant |
| :--- | :--- | :--- |
| `TS*` | `tsc` | Zero TypeScript compiler syntactic/semantic diagnostics (cannot be suppressed) |
| `no-type-holes` | `type-safety` | Forbids `any`, `as` casts (except `as const`), `<T>x`, `!` non-null assertions, and fake type guards `(x): x is T => true` (`satisfies` allowed) |
| `single-exported-function` | `structure` | Exactly 1 runtime export (function, `flow(...)`, cohesive capability record `as const`, or immutable descriptor like `Codec`/`React.Context`/`Optic`/`ReadonlySet`/`ReadonlyMap`; pure barrels exempt) |
| `export-requires-satisfies` | `export-satisfies` | Exported capability/descriptor must use `satisfies <ConcreteType>` (forbids `satisfies typeof ...` and catch-all `(...args: never[]) => unknown`) |
| `no-disallowed-top-level` | `structure` | Only imports, types, private functions, Optics, ADT matchers, `fp-ts` typeclass instances, immutable descriptors, and pure/derived immutable constants (`Object.freeze`/`Object.keys`/configured pure constructors) |
| `invalid-suppression` | `structure` | Audited inline suppressions must use `// fancy-lint-ignore <rule-id>: <reason>` with a non-empty reason (and cannot suppress `tsc` / `TS*`) |
| `no-pipe` | `point-free` | Forbids eta-reducible `(x) => pipe(x, ...)` (use `flow(...)`); allows `pipe(value, ...)` for local values, `Do` notation, and generic-first-step chains |
| `no-nested-flow` | `point-free` | Forbids `flow(...)` nested inside another `flow(...)` |
| `no-trivial-flow` | `point-free` | Forbids 0-step or 1-step `flow(f)` |
| `unary-arity-only` | `point-free` | Functions must have arity at most 1 (0-arg pure factories/hooks, unary functions, and externally-typed multi-arg library callbacks like `RA.reduce` allowed) |
| `max-curry-depth` | `point-free` | Forbids curried chains deeper than 3 levels (`a => b => c => d => ...`); collapse into an input record or 2-level `(ctx) => (input)` |
| `no-inline-lambda` | `point-free` | Forbids complex anonymous lambdas (permits trivial projections, trivial predicates, and lazy thunks in branching combinators) |
| `no-eta-reducible` | `point-free` | Forbids `x => f(x)` wrappers for single-signature unary callees (exempts method-binding wrappers, overloaded functions, and multi-param/rest callees) |
| `no-block-body` | `declarative-purity` | Forbids imperative `{ ... }` block bodies (permits pure `const`-binding blocks where every `const` is referenced before `return <expr>;`) |
| `no-imperative-constructs` | `declarative-purity` | Forbids `let`/`var`, `if`, `switch`, `for`, `while`, `try`/`catch`, `throw`, `async`/`await`, `=`, `++`/`--` |
| `no-mutating-methods` | `declarative-purity` | Forbids `.push`, `.pop`, `.splice`, `.sort`, `.reverse`, `.forEach`, `Object.assign` |
| `no-ternary` | `branching` | Forbids nested `? :` ternary expressions (single-level flat ternaries allowed) |
| `no-nested-bool-match` | `branching` | Forbids nested `B.match` pyramids; use `ts-pattern` tuple/ADT matching instead |
| `no-nullish-operators` | `branching` | Forbids `?.` and `??` |
| `ts-pattern-exhaustive` | `branching` | Requires `ts-pattern` `match(...)` chains to end in `.exhaustive()` |
| `no-nullable-types` | `monad` | Forbids `null`/`undefined` in signatures, type aliases, and `Option<T \| null>` (allows `void`, `Promise<T \| null>` boundary ports, and `O.fromNullable` lifts/wrappers) |
| `no-raw-promise` | `monad` | Forbids raw `Promise<T>` in signatures (`Task`/`TaskEither` and `TE.tryCatch` lifts allowed) |
| `no-nested-spread` | `optic` | Forbids nested object spreads (`{ ...a, b: { ...a.b, c } }`); use `monocle-ts` Optics |

---

## Tier 2: Advisory AI Hints (`exit 0`)

| Hint Category | Static Signal | Guidance Provided |
| :--- | :--- | :--- |
| `adt-over-flags` | Multi-boolean structs, boolean+optional pairs, `status: string`, boolean params | Suggests Discriminated Union ADTs + `ts-pattern` |
| `newtype-brand` | Raw `string`/`number` domain fields in exported types | Suggests `newtype-ts` `Newtype<...>` + `iso`/`prism` |
| `pattern-matching-depth` | Shallow 1-level `match` whose handlers branch again | Suggests `P.when`, `P.select`, `P.union`, and tuple matrix matching |
| `ddd-decomposition` | `flow` exceeding `--max-flow-steps`, or mixed pure + I/O steps | Suggests named sub-flows and pure `Either` core / `TaskEither` shell split |
| `arity-strategy` | Multi-parameter functions or curried chains of 3+ levels | Advises **Input/Domain Record** (`(input: FnInput) => ...`) by default, or **at most 2–3 curried levels** only when outer args are partially applied |
| `monad` | Threaded config/deps across helpers or `Array<Effect<T>>` | Suggests `Reader`/`ReaderTaskEither` or `RA.traverse` |
| `optic` | Shared nested accessors across pipelines, nested immutable updates, or deep optional traversals | Suggests `Lens.fromPath`, `Optional`/`Prism`, or `Traversal` |
| `declarative-combinator` | Self-recursion or manual `reduce` | Suggests `RA.filterMap`, `RA.partitionMap`, `Monoid.concatAll` |
| `inference-hygiene` | Simple unexported bindings with redundant return types/`satisfies` | Suggests omitting redundant annotations (exempts curried, generic, and HKT/complex-union helpers) |

### Cross-File DAG & Pattern Discovery Hints (Tier 2, `exit 0`)

Built automatically from the `ts.Program` project graph (for both single-file and multi-file/directory invocations; test/spec/fixture files are excluded from ambient DAG metrics unless explicitly targeted):

| Hint Category | Graph / Structural Signal | Guidance Provided |
| :--- | :--- | :--- |
| `junk-drawer-directory` | Name-agnostic low-cohesion directory (`clusters`, disjoint callers, heterogeneous fan-out or mixed domain types; exempts cohesive pure primitive libraries) | Suggests splitting by domain/capability and co-locating single-caller modules |
| `misplaced-scope` | Module in a shared/sibling folder whose callers all sit in one narrower feature subtree (LCA) or a single caller file | Suggests co-locating to the callers' LCA directory |
| `dependency-cycle` | Tarjan Strongly Connected Component (SCC) of size ≥ 2 breaking DAG acyclicity | Reports concrete witness cycle and suggests leaf type extraction or `Reader`/inversion |
| `hub-bottleneck` | High fan-in combined with heterogeneous external/cross-directory fan-out | Suggests separating pure domain transformations from external adapters |
| `over-fragmented-module` | Tiny single-caller module (`fan-in = 1`, `fan-out ≤ 1`, `≤ 25` LOC, `≤ 3` private bindings, no exported domain model or external adapter) | Suggests inlining into its sole caller until a second caller emerges |
| `over-consolidated-module` | Module whose effective root fans out into `≥ 3` substantial (`≥ 5` bindings / `≥ 40` LOC) or `≥ 2` heavy (`≥ 15` bindings / `≥ 100` LOC, `≥ 300` LOC file) exclusive private subgraphs | Suggests extracting cohesive private subgraphs into sibling modules |
| `trapped-common-helper` | Non-trivial private helper duplicated across `≥ 3` modules (configurable via `--min-pattern-occurrences`) | Suggests promoting to a shared leaf module (`fan-in ≥ 3`) for discoverability |
| `missing-domain-model` | Repeated field clusters, reinvented ADTs with identical tag sets, or repeated raw primitive domain fields across files | Suggests canonical Value Objects, shared ADTs, or shared `newtype-ts` brands |
| `pipeline-motif` | Recurring `flow(...)` step sequences / `fp-ts` combinator chains across files | Suggests reusable generic combinator / Kleisli pipeline abstractions |
| `generic-abstraction` | Monomorphic types sharing the same parameterized skeleton over distinct domain types, or ad-hoc `Semigroup`/`Monoid`/`Eq`/`Ord` shapes | Suggests parametric generic data types (`Paginated<T>`, etc.) and `fp-ts` typeclass instances |
| `environment-threading` | Same env/config/client dependency threaded across connected modules in the call DAG | Suggests `Reader<Env, A>` or `ReaderTaskEither<Env, E, A>` |
| `architectural-motif` | Parallel same-signature domain modules, pure-to-I/O effect leakage, or shared cross-file nested access paths | Suggests Strategy/Registry dispatch, Functional Core / Imperative Shell, or shared `monocle-ts` Optics |

---

## Project Structure

| Path | Purpose |
| :--- | :--- |
| `src/index.ts` | Public library API (`analyzeFiles` returning unified `ProjectAnalysisReport`) |
| `src/cli.ts` & `bin/fancy-ts-linter.mjs` | CLI argument parsing, directory support, and exit-code handling |
| `src/compiler/` | `tsconfig.json` loader, `tsc` diagnostics, TypeChecker predicates |
| `src/ir/moduleGraph.ts` | Single-file Module IR and `TypeFlowGraph` extractor |
| `src/graph/` | File discovery, exclusions, and full Project DAG builder (Tarjan SCC, layering, directory cohesion) |
| `src/crossFile/` | Cross-file DAG smell detectors & repeating pattern/abstraction discovery engine |
| `src/rules/` | Tier 1 hard-error rule implementations |
| `src/hints/` | Single-file Tier 2 AI hint detectors |
| `src/reporters/` | Unified `ProjectAnalysisReport` JSON and Markdown formatters |
| `test/fixtures/canonical/` | Golden canonical FP modules (0 Tier 1 errors) |
| `test/fixtures/violations/` | Imperative & hint-triggering test fixtures |
