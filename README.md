# eml-tools

Analyze email messages and decode MIME content.

## Features

- **Email Inspector**: inspect a snapshot of the current message, including unsaved edits.
- **Delivery Report**: follow the route through mail servers, compare UTC timestamps and jump to the original headers.
- **MIME Structure**: inspect nested parts, transfer encodings, character sets, sizes and attachment names.
- **Navigation**: browse headers and MIME parts in the source or switch inspector sections from Navigation Panel.
- **Decoding**: open decoded text separately, copy it or transform a selection in place.
- **Export**: save a decoded part, extract attachments or collect unique email addresses.
- **Drafts**: create a separate plain-text copy with common identifiers replaced.

![Follow the delivery route and inspect the results recorded by mail servers.](.github/demo.png)

![Inspect nested MIME parts and their encodings beside the message outline.](.github/demo-mime.png)

![Navigate the live source by header, body type and decoded attachment name.](.github/demo-source.png)

![Browse the rendered message, its attachments and quoted replies in Navigation Panel.](.github/demo-preview.png)

## Installation

To install `eml-tools` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/eml-tools`.

## Inspecting a message

In an EML text editor, choose Packages > EML Tools > Show Email Inspector. With `eml-preview` installed, you can also right-click the message header. Click a hop, authentication header or part number to jump to its source. Right-click a MIME row to open, copy or save its content. Reopen the inspector after changing the source. It holds a snapshot in memory for the lifetime of the tab and is omitted from saved sessions.

The report shows results recorded by the receiving servers. It does not verify signatures. The oldest Received header comes first. The first interval uses the sender's Date header and later intervals compare consecutive hops. Incorrect clocks and untrusted headers can affect these values. MIME sizes describe the encoded payload in the source.

Install `navigation-panel` and `language-eml` for source navigation. The adapter reads the active buffer's Tree-sitter structure. The inspector and text commands also work on `.eml` files without a grammar. The preview supplies its own separate outline of rendered messages.

## Editing and privacy

With no selection, a transfer conversion acts on the current text part and updates its encoding header in the same undo operation. With a partial selection only the selection changes. Use Open Decoded Content to preserve the original. Edits to signed mail may invalidate its signature. Binary parts can be saved separately.

Create Anonymized Copy produces a new draft using the first plain text body or the text extracted from HTML. It omits delivery headers and message identifiers, replaces known display names, common addresses, domains, URLs and IP addresses, and offers to remove all attachments. Kept attachments receive generic names but retain their original bytes. Review every draft before sharing. Names, signatures, personal details, uncommon formats and attachment contents may still identify people.

## Commands

Commands available in `lumine-text-editor:not([mini])` and `[data-eml-message]`:

- `eml-tools:show-inspector`: open the message overview,
- `eml-tools:show-delivery-report`: inspect delivery timing and reported authentication,
- `eml-tools:show-mime-structure`: browse MIME parts,
- `eml-tools:extract-email-addresses`: list unique addresses in a new editor,
- `eml-tools:create-anonymized-copy`: prepare a separate redacted draft.

Commands available in `lumine-text-editor:not([mini])` and `.eml-inspector .eml-part`:

- `eml-tools:open-decoded-content`: open the current text part in a new editor,
- `eml-tools:copy-decoded-content`: copy its decoded text,
- `eml-tools:copy-content-type`: copy the media type,
- `eml-tools:copy-content-id`: copy the content identifier,
- `eml-tools:save-mime-part`: save the decoded bytes.

Commands available in `lumine-text-editor:not([mini])`:

- `eml-tools:decode-encoded-words`: decode RFC 2047 words in a header or selection,
- `eml-tools:decode-base64`: decode Base64 text,
- `eml-tools:encode-base64`: encode text as Base64,
- `eml-tools:decode-quoted-printable`: decode quoted-printable text,
- `eml-tools:encode-quoted-printable`: encode text as quoted-printable,
- `eml-tools:fold-header`: wrap the current header,
- `eml-tools:unfold-header`: join header continuation lines,
- `eml-tools:toggle-quote`: add or remove a reply quote level,
- `eml-tools:extract-attachments`: save attachments to a folder, numbering duplicate names.

Commands available in `.eml-inspector .eml-part`:

- `eml-tools:go-to-source`: reveal the selected MIME part in the source.

## Customization

Adjust table spacing in `styles.css`.

```css
.eml-inspector td {
  padding: 0.4em 0.7em;
}
```

## Services

- `navigation.adapter`: provided to Navigation Panel to navigate EML source and inspector sections.
- `background-tips.provider`: provided to background tips to suggest inspecting messages.
- [`eml.message`](https://github.com/lumine-code/eml-preview/blob/master/docs/eml.message.md): consumed to inspect messages from their previews.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
