# Host model catalog bridge

The staged upstream language-model metadata comes from the authenticated Host owner's live model runtime and selected model scope. Model execution continues through the Host CodingSession broker. No Host auth file, transport headers, provider URL or credential belongs in this protocol.

`model-catalog.mjs` exports `createHostModelCatalog({resolveBinding, readCatalog, setDefaults})`. Its `invoke(request, context)` accepts the following requests through the existing synchronous RPC server.

```js
// Worker
synchronous.call("models", {
  operation: "snapshot",
  scope: { ownerSessionId, projectId, conversationId },
});

// Host invokeSynchronous receives method === "models" and args === [request].
await hostModelCatalog.invoke(args[0], context);
```

`scope` can contain only an owner for the global catalog. Project and conversation selections must also match that owner's authoritative project record and durable conversation binding. A background lookup without an HTTP owner requires both project and conversation IDs. The Host resolver recovers their exact durable owner and requires the corresponding active lease. It rejects mismatched HTTP/durable owners, stale generations and draining owners. The shared worker currently supplies the owner field over a common port; that field alone is not proof of request origin. Request admission and the same-worker plugin isolation boundary must be resolved before release.

`resolveBinding(scope, context)` returns an authorized binding with `ownerSessionId` and `assertCurrent()`. `readCatalog(binding)` returns the following metadata, freshly derived from the Host model runtime and current settings.

```js
{
  revision, // Stable CAS identity for the owner generation, catalog and defaults.
  models: [{
    provider, id, name, reasoning,
    reasoningLevels, // Required exact list from the Host SDK.
    providerName, // Optional display text.
    thinkingLevelMap, input, contextWindow, maxTokens, cost, // Optional metadata.
  }],
  defaultModel: { provider, id }, // Optional when Host has no selected default.
  defaultReasoningLevel,
}
```

The Host supplies only admitted, available models, in its selector order. The bridge rejects duplicate identities, invalid defaults, explicit disabled entries and built-in native CLI providers. Projection copies only the listed safe fields, bounded to 20,000 models and 16 MiB of serialized UTF-8 metadata. `reasoningLevels` is authoritative even when the upstream version derives different levels from `thinkingLevelMap`.

`setDefaults` requests add `model`, `reasoningLevel` and `expectedRevision`. The Host callback `setDefaults(binding, change, assertCurrent)` must check the revision again inside its settings transaction, apply Host model permissions, reject shadowing project settings through `shadowingProjectKeys`, and persist with `writeDefaultPreferences`. It must check `assertCurrent` immediately before mutation. The bridge rechecks the binding after awaited reads and writes and confirms the new effective defaults by reading them back.

The Worker installs its interface before importing the staged app.

```js
globalThis.__PI_OWN_OHMYGAME_MODELS__ = createWorkerModelCatalog({
  call: (request) => synchronous.call("models", request),
  resolveScope: () => ({ ownerSessionId: requestScope.getStore()?.sessionId }),
});
```

`resolveScope` obtains the owner from trusted request context. App calls supply project/conversation selectors when available. Every lookup fetches fresh Host metadata. A missing synchronous transport or owner binding throws explicitly.

Apply `adaptOhMyGameModelsApp(appSource)` from `patch-upstream.mjs` to the private staged `dist/daemon/app.js`, after the conversations, capabilities and lifecycle adaptations. It verifies fixed upstream blocks before changing them. Include the adapter and all used sidecars in the existing package hash manifest. Preserve the pinned original build.

The adaptation covers `/models`, `/models/default`, `availableModel`, default conversation selection, conversation details/model/reasoning, usage context-window metadata and onboarding's model check. `/models?runtimes=1` returns the same admitted Host language models. Native CLI conversation/default selections fail explicitly until a Host runtime adapter exists. No fixed model ID is introduced; when Host settings have no selectable default, the catalog uses the first model in Host selector order.

Media catalogs and execution, Canvas text generation, project-name generation execution, provider/auth settings, native CLI discovery/login/account management and plugin-provider configuration still use upstream mode-local services. The model catalog bridge does not provide Host credentials or an execution implementation for those services. Their owner-bound integration remains separate work.

The upstream test uses the real compiled app, isolated Worker and synchronous Host RPC with synthetic model metadata. Its session factory rejects model execution. It exercises owner separation, defaults, conversation creation/model changes and reasoning support without a provider request.
