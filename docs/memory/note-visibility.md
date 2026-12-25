# Who can see a note or document

Ontologiql keeps notes and uploaded documents inside one company. Inside that company, each item has one of two settings:

- **Everyone in the company**
- **Only me**

An upload asks which setting to use before it starts. The default is **Everyone in the company**. A note saved from a chat starts as **Only me**. Notes that already existed before this rule stay visible to the whole company.

A missing setting is treated as **Everyone in the company**. If the setting cannot be read, the item is hidden from everyone. An admin can then delete it.

## What other people see

A private note does not appear in recall, search, the Memory page, source links, original files, or export for anyone except its owner. Result counts do not include it, so its title and existence stay hidden.

An API key sees company items plus the private items of the person who created the key. Older keys that have no person see company items only. An Agent Chat turn uses the thread owner's view.

An answer or summary made from a private item is private. A thread that used a private item cannot be shared by guest link. The console says why.

The owner can change the setting. The audit log records the change without the note title.

## Admins

Admins can see that private items exist: how many, how large, and who owns them. They can delete those items. The product does not show admins the content.

This is a **product rule, not encryption**. Someone with access to the servers or the stored files can still read the bytes. The console, search, and agent tools follow the rule above.

## When someone leaves

An admin chooses one of:

- delete that person's private items
- hand them to a named person

Private items are never made visible to everyone as part of removal.
