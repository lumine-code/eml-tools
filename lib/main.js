const { CompositeDisposable, Disposable } = require("lumine");
const path = require("node:path");
const editorScope = "lumine-text-editor:not([mini])";
const entryPoints = {
  "show-inspector": "Inspect the envelope, MIME structure and delivery route.",
  "show-delivery-report": "Review the delivery route and reported authentication results.",
  "show-mime-structure": "Inspect the message parts and their transfer encodings.",
  "extract-email-addresses": "Collect distinct addresses in a new text editor.",
  "create-anonymized-copy": "Create a redacted draft to review before sharing.",
};
const parts = {
  "open-decoded-content": "Open the decoded text part in a new editor.",
  "copy-decoded-content": "Copy decoded text without changing the source.",
  "save-mime-part": "Save this part without its transfer encoding.",
  "copy-content-type": "Copy the media type of this part.",
  "copy-content-id": "Copy the content identifier of this part.",
};
const transforms = {
  "decode-encoded-words": "Decode encoded words in a selection or the current header.",
  "decode-base64": "Decode the selection or the current Base64 text part.",
  "encode-base64": "Encode the selection or the current text part as Base64.",
  "decode-quoted-printable": "Decode the selection or the current quoted-printable text part.",
  "encode-quoted-printable": "Encode the selection or the current text part as quoted-printable.",
  "fold-header": "Wrap this header at whitespace using continuation lines.",
  "unfold-header": "Join the continuation lines of this header.",
  "toggle-quote": "Add or remove a reply quote level on plain text lines.",
};

function editorFor(target) {
  const editor = target?.closest?.(editorScope)?.getModel?.();
  if (
    editor &&
    !editor.isDestroyed() &&
    (editor.getGrammar().scopeName === "text.eml" ||
      path.extname(editor.getPath() || "").toLowerCase() === ".eml")
  )
    return editor;
}

function descriptors(commands, resolve, run) {
  return Object.fromEntries(
    Object.entries(commands).map(([id, description]) => [
      "eml-tools:" + id,
      {
        description,
        isAvailable: ({ target }) => Boolean(resolve(target, id)),
        didDispatch: ({ target }) => {
          const context = resolve(target, id);
          if (context) return run(context, id, target);
        },
      },
    ]),
  );
}

module.exports = {
  initialize() {
    this.providers ??= new Set();
    this.inspectors ??= new Map();
  },
  activate() {
    this.initialize();
    this.controller = new AbortController();
    const execute = (ctx, id) => this.execute(ctx, id);
    this.subscriptions = new CompositeDisposable(
      lumine.commands.add(
        editorScope,
        descriptors(
          {
            ...entryPoints,
            ...parts,
            ...transforms,
            "extract-attachments": "Save all attachments to a chosen folder.",
          },
          (target, id) => {
            const owner = editorFor(target);
            if (!owner || (transforms[id] && owner.isReadOnly())) return;
            return { owner };
          },
          execute,
        ),
      ),
      lumine.commands.add(
        "[data-eml-message]",
        descriptors(
          entryPoints,
          (target) => {
            for (const provider of this.providers) {
              const owner = provider.service.itemForTarget(target);
              if (owner) return { owner, provider };
            }
          },
          execute,
        ),
      ),
      lumine.commands.add(
        ".eml-inspector .eml-part",
        descriptors(
          { ...parts, "go-to-source": "Jump to the source of this MIME part." },
          (target, id) => {
            const view = this.inspectors.get(target.closest(".eml-inspector"));
            if (view?.canAct(id, target)) return view;
          },
          (view, id, target) => view.run(() => view.ctx.act(id, view.partFor(target))),
        ),
      ),
    );
  },
  consumeMessage(service) {
    if (!service?.getSource || !service.itemForTarget || !service.openSource)
      return new Disposable();
    this.initialize();
    const provider = { service, controller: new AbortController() };
    this.providers.add(provider);
    lumine.commands.invalidateAvailability();
    return new Disposable(() => {
      provider.controller.abort();
      this.providers.delete(provider);
      lumine.commands.invalidateAvailability();
    });
  },
  async execute({ owner, provider }, id) {
    const signal = provider
      ? AbortSignal.any([provider.controller.signal, this.controller.signal])
      : this.controller.signal;
    try {
      return await require("./actions").execute(
        owner,
        provider?.service,
        id,
        signal,
        (ctx, command) => this.openInspector(ctx, command, signal),
      );
    } catch (error) {
      if (!signal.aborted && error.name !== "AbortError")
        lumine.notifications.addWarning("EML Tools", { detail: error.message });
    }
  },
  async openInspector(ctx, command, signal) {
    const section =
      command === "show-delivery-report"
        ? "delivery"
        : command === "show-mime-structure"
          ? "mime"
          : "overview";
    for (const existing of this.inspectors.values()) {
      if (existing.ctx.owner === ctx.owner && existing.ctx.current()) {
        existing.show(section);
        return lumine.workspace.open(existing, { searchAllPanes: true, signal });
      }
    }
    const Inspector = require("./inspector");
    const view = new Inspector(ctx, section);
    this.inspectors.set(view.element, view);
    view.onDidDestroy(() => this.inspectors.delete(view.element));
    try {
      return await lumine.workspace.open(view, { pane: ctx.pane, signal });
    } finally {
      if (!lumine.workspace.paneForItem(view)) view.destroy();
    }
  },
  provideNavigationAdapter() {
    const panels = this.inspectors;
    const inspector = (item) => !!item && panels.get(item.element) === item;
    return {
      handlesItem: (item) =>
        inspector(item) ||
        (lumine.workspace.isTextEditor(item) && item.getGrammar().scopeName === "text.eml"),
      observeHeaders: (item, callback) =>
        inspector(item) ? item.observe(callback) : require("./navigation").observe(item, callback),
      navigateTo: (item, header, options) => {
        if (inspector(item)) {
          item.show(header.id);
          if (options?.focus !== false) item.focus();
        } else if (!item.isDestroyed() && item.getGrammar().scopeName === "text.eml") {
          require("./navigation").reveal(item, header.startPoint.row, options);
        }
      },
    };
  },
  provideBackgroundTips() {
    return {
      packageName: "eml-tools",
      tips: [
        "{% if keys['eml-tools:show-inspector'] %}Use {{ 'eml-tools:show-inspector' | keystroke }} to inspect an email message.{% else %}Use Email Inspector to trace message delivery and explore MIME parts.{% endif %}",
      ],
    };
  },
  deactivate() {
    this.controller?.abort();
    this.subscriptions?.dispose();
    for (const provider of this.providers ?? []) provider.controller.abort();
    this.providers?.clear();
    for (const view of this.inspectors?.values() ?? []) {
      const pane = lumine.workspace.paneForItem(view);
      if (pane) pane.destroyItem(view);
      else view.destroy();
    }
  },
};
