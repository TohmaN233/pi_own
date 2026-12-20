# Harness evolution search example

From the repository root, run the offline protocol demonstration with:

```sh
npm exec --workspace @earendil-works/pi-evals -- tsx examples/harness-evolution-search.ts
```

The example creates a temporary SQLite store, uses synthetic local scores, prints probe and
qualification receipt IDs, and removes the store afterward. It demonstrates the protocol only;
its scores do not establish real improvement, and it never accepts a candidate.

For a real local evaluation, import `searchHarnessEvolution` from
`packages/evals/src/harness-evolution-search.ts` in a trusted suite module and pass the fixed
case splits, explicit configuration, evaluator rubric, and executor. Keep the probe and
qualification inputs disjoint and provide the executor only the local capabilities needed by
that suite. The driver does not load suite modules, choose a model/provider, or accept results.
