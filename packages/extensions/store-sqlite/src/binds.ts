/** The positional values `bun:sqlite` binds. Declared here: the package's ambient `bun:sqlite` types do not export it. */
type SqliteBind = string | number | bigint | boolean | null | NodeJS.TypedArray;

/**
 * Checks the values a shared query builder hands over as `unknown[]` before they reach `bun:sqlite`. An unsupported
 * value (an object, an array, a `Date`, a function) throws here, so no statement runs with it: `bun:sqlite` would
 * read a plain object as named parameters. `undefined` stays SQL `NULL`, as `bun:sqlite` binds it.
 */
export function sqliteBinds(values: readonly unknown[] = []): SqliteBind[] {
  return values.map((value, index) => {
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return value;
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return value as NodeJS.TypedArray;
    // The type only: a bound value can be user content.
    throw new TypeError(`SQLite parameter ${index + 1} has unsupported type ${typeof value}`);
  });
}
