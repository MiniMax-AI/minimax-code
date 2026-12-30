/**
 * Bidirectional compile-time guards for static SDK contract tables (methods, data domains and
 * observe-event matchers). Neither missing entries nor stray keys on empty (`{}`) or `as const`
 * records may slip past `satisfies`.
 */

export type MethodNameOf<T> = {
  [K in keyof T]-?: T[K] extends (...args: never[]) => unknown ? K : never;
}[keyof T] &
  string;

export type ExactKeySet<Expected extends string, Table> = {
  readonly [K in keyof Table | Expected]: K extends Expected ? true : never;
};

type ExactMethodRecord<Domain, Entry> = {
  readonly [K in keyof Entry | MethodNameOf<Domain>]: K extends MethodNameOf<Domain> ? true : never;
};

export type ExactDomainMethodTable<Context, Table> = {
  readonly [D in keyof Table | keyof Context]: D extends keyof Context
    ? ExactMethodRecord<Context[D], D extends keyof Table ? Table[D] : never>
    : never;
};

type ObserveEventMatcherField<M> = [M] extends [never]
  ? never
  : {
      [K in keyof M & string]: {
        readonly name: K;
        readonly required: Record<string, never> extends Pick<M, K> ? false : true;
      };
    }[keyof M & string];

type ExactEventMatcherList<ExpectedField, ActualList> = [ExpectedField] extends [never]
  ? readonly []
  : [ExpectedField] extends [{ readonly name: string }]
    ? ActualList extends readonly { readonly name: string }[]
      ? Exclude<ExpectedField['name'], ActualList[number]['name']> extends never
        ? readonly ExpectedField[]
        : never
      : readonly ExpectedField[]
    : never;

export type ExactObserveMatcherTable<
  Events extends { readonly [E in keyof Events]: { readonly matcher: unknown } },
  Table,
> = {
  readonly [E in keyof Table | keyof Events]: E extends keyof Events
    ? ExactEventMatcherList<
        ObserveEventMatcherField<Events[E]['matcher']>,
        E extends keyof Table ? Table[E] : never
      >
    : never;
};

export function defineExactKeySet<Expected extends string>() {
  return <const Table>(table: Table & ExactKeySet<Expected, Table>): Readonly<Table> =>
    Object.freeze(table);
}

export function defineExactDomainMethods<Context>() {
  return <const Table>(table: Table & ExactDomainMethodTable<Context, Table>): Readonly<Table> =>
    Object.freeze(table);
}

export function defineExactObserveMatchers<
  Events extends { readonly [E in keyof Events]: { readonly matcher: unknown } },
>() {
  return <
    const Table extends Record<
      string,
      readonly { readonly name: string; readonly required: boolean }[]
    >,
  >(
    table: Table & ExactObserveMatcherTable<Events, Table>,
  ): Readonly<Table> => Object.freeze(table);
}
