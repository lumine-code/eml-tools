module.exports = {
  version: 1,
  dependencies: ["language-eml", "navigation-panel", "eml-preview"],
  viewport: { width: 1120, height: 640 },
  async prepare({ lumine, state, fixture }) {
    state.source = await lumine.workspace.open(fixture("Review.eml"), { opener: "text-editor" });
    await state.source.whenGrammarSettled();
  },
  scenes: [
    {
      id: "delivery",
      file: "demo.png",
      caption: "Follow the delivery route and inspect the results recorded by mail servers.",
      async run({ command, state, lumine, waitFor }) {
        command("eml-tools:show-delivery-report", state.source.getElement());
        await waitFor(
          () => lumine.workspace.getActivePaneItem()?.element?.classList.contains("eml-inspector"),
          "email inspector",
        );
        state.inspector = lumine.workspace.getActivePaneItem();
      },
      ready: ({ state }) => state.inspector?.element.textContent.includes("ESMTPS TLSv1.3"),
    },
    {
      id: "structure",
      file: "demo-mime.png",
      caption: "Inspect nested MIME parts and their encodings beside the message outline.",
      async run({ command, state, waitFor }) {
        state.inspector.tabs.get("mime").click();
        command("navigation-panel:open", state.inspector.element);
        await waitFor(
          () =>
            document
              .querySelector(".navigation-panel,.navigation-tree")
              ?.innerText.includes("MIME Structure"),
          "inspector navigation",
        );
      },
      ready: ({ state }) => state.inspector.element.querySelectorAll(".eml-part").length === 5,
    },
    {
      id: "source",
      file: "demo-source.png",
      caption: "Navigate the live source by header, body type and decoded attachment name.",
      async run({ lumine, state }) {
        await lumine.workspace.open(state.source, { searchAllPanes: true });
        state.source.setCursorBufferPosition([0, 0]);
      },
      ready: () =>
        document
          .querySelector(".navigation-panel,.navigation-tree")
          ?.innerText.includes("survey.csv"),
    },
    {
      id: "preview",
      file: "demo-preview.png",
      caption:
        "Browse the rendered message, its attachments and quoted replies in Navigation Panel.",
      async run({ lumine, state, fixture }) {
        state.preview = await lumine.workspace.open(fixture("Review.eml"), {
          opener: "eml-preview",
        });
        await state.preview.ready;
      },
      ready: () =>
        document
          .querySelector(".navigation-panel,.navigation-tree")
          ?.innerText.includes("Attachments") &&
        !!document.querySelector(".eml-viewport table, .eml-viewport p"),
    },
  ],
};
